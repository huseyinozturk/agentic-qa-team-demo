// The control UI server (phase 6A): a small local web page for the owner.
//   node control/cli.ts ui [--port <n>]      (default 4030; --port 0 picks a free port)
// Binds 127.0.0.1 only, stays in the foreground until SIGINT/SIGTERM, prints
// `UI http://127.0.0.1:<port>` as its FIRST stdout line. A busy port: exit 3.
// Every change goes through the same control-plane code the CLI uses
// (scenario.ts, tracker.ts, chat.ts, sources.ts, lib.ts); stack start/stop run
// as child processes exactly like the CLI. Every request that changes something
// (any method other than GET) must carry `X-Control-UI: 1` and a Host of
// 127.0.0.1:<port> or localhost:<port>, else 403 and nothing changes.
// The owner's own scenarios are saved in scenarios-local/ (SCENARIOS_LOCAL_DIR),
// the same formats the repository scenarios use, validated by the same
// validators; they have no answer key and are never scored here.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ROOT, stateDir, toolsDir, scenariosDir, scenariosLocalDir, readState, writeState, now, parseDuration, isDate, loadYaml } from '../lib.ts';
import { listScenarios, findScenario, loadScenario, applyScenario, validateScenario, PAYMENT_MODES, SELLERS_MODES, SHIPPING_MODES, type ScenarioFile } from '../scenario.ts';
import { loadRegistry } from '../registry.ts';
import { loadTracker, mergeOverlay, viewAt, validateTracker, type Ticket, type Tracker } from '../tracker.ts';
import { loadChatChannels, mergeChatOverlay, flattenChannel, type ChatChannel } from '../chat.ts';
import { sourcesEffective } from '../sources.ts';

const UI_DIR = path.join(ROOT, 'control', 'ui');
const INTEGRATIONS = ['payment', 'sellers', 'shipping'] as const;

type Json = Record<string, unknown>;
const problems = (prefix: string, list: string[]): { error: string; problems: string[] } => ({
  error: prefix,
  problems: list,
});

// ---------------------------------------------------------------- helpers (the control code, imported - never copied)

// The stack record the CLI writes; read-only here. "running" = every recorded pid still answers.
type StackJson = { pids: Record<string, number> };
function stackRunningSync(): boolean {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(stateDir(), 'stack.json'), 'utf8')) as StackJson;
    return Object.values(s.pids ?? {}).every((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function currentState(): Json {
  const st = readState();
  let description: string | null = null;
  let custom = false;
  if (st.scenario) {
    const found = findScenario(st.scenario);
    if (found) {
      try {
        description = loadYaml<ScenarioFile>(found.file).description ?? null;
        custom = found.custom;
      } catch {
        /* an unreadable scenario file still shows the applied name */
      }
    }
  }
  return { scenario: st.scenario, clock: st.clock, description, custom, stack: { running: stackRunningSync() } };
}

// The effective tickets at the clock (what `control tracker effective` prints).
function effectiveTracker(): Tracker {
  const st = readState();
  let t = loadTracker();
  if (st.scenario) {
    const { file, sc } = loadScenario(st.scenario);
    if (sc.tracker) t = mergeOverlay(t, loadYaml(path.join(path.dirname(file), sc.tracker)));
  }
  return viewAt(t, now().getTime());
}

// The effective chat channels at the clock, flattened.
function effectiveChat(): { channel: string; messages: { at: string; author: string; text: string }[] }[] {
  const st = readState();
  let channels = loadChatChannels();
  if (st.scenario) {
    const { file, sc } = loadScenario(st.scenario);
    if (sc.chat) channels = mergeChatOverlay(channels, loadYaml(path.join(path.dirname(file), sc.chat)));
  }
  const clockMs = now().getTime();
  return channels.map(flattenChannel).map((c) => ({
    channel: c.channel,
    messages: c.messages.filter((m) => isDate(m.at) && Date.parse(m.at) <= clockMs),
  }));
}

// The effective sources of the applied scenario (or the base files with none applied).
function effectiveSources(): { problems: string[]; docs: Record<string, string>; designs: Record<string, string> } {
  const st = readState();
  const read = (dir: string) =>
    Object.fromEntries(
      fs
        .readdirSync(dir)
        .filter((n) => n.endsWith('.md'))
        .sort()
        .map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]),
    );
  if (!st.scenario) return { problems: [], docs: read(path.join(toolsDir(), 'docs')), designs: read(path.join(toolsDir(), 'designs')) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-sources-'));
  try {
    const eff = sourcesEffective(st.scenario, tmp, undefined, undefined);
    if (eff.problems.length) return { problems: eff.problems, docs: {}, designs: {} };
    return { problems: [], docs: read(path.join(tmp, 'docs')), designs: read(path.join(tmp, 'designs')) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The listing shape of one scenario.
function scenarioCard(name: string): Json | null {
  const found = findScenario(name);
  if (!found) return null;
  const sc = loadYaml<ScenarioFile>(found.file);
  const dir = path.dirname(found.file);
  const bugs = [...new Set([...(sc.backend?.bugs ?? []), ...Object.values(sc.surfaces ?? {}).flatMap((s) => s?.bugs ?? [])])].sort();
  let tickets = 0;
  let chat = 0;
  try {
    if (sc.tracker) tickets = (loadYaml<{ tickets?: unknown[] }>(path.join(dir, sc.tracker)).tickets ?? []).length;
  } catch {
    /* a broken overlay shows as 0 */
  }
  try {
    if (sc.chat) chat = flattenChannel(loadYaml<ChatChannel>(path.join(dir, sc.chat))).messages.length;
  } catch {
    /* a broken overlay shows as 0 */
  }
  return {
    name,
    description: sc.description ?? '',
    clock: sc.clock ?? null,
    custom: found.custom,
    hasKey: fs.existsSync(path.join(dir, 'expected.yaml')),
    modes: sc.backend?.modes ?? [],
    bugs,
    integrations: Object.fromEntries(
      INTEGRATIONS.map((i) => [i, sc.integrations?.[i]?.mode ?? 'none']),
    ),
    tickets,
    chat,
  };
}

// Everything the editor needs to load one scenario.
function scenarioDetail(name: string): Json | null {
  const card = scenarioCard(name);
  if (!card) return null;
  const found = findScenario(name)!;
  const sc = loadYaml<ScenarioFile>(found.file);
  const dir = path.dirname(found.file);
  const readMd = (rel: string | undefined) => {
    const out: Record<string, string> = {};
    const target = rel ? path.join(dir, rel) : null;
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isDirectory()) return out;
    for (const e of fs.readdirSync(target)) {
      if (e.endsWith('.md')) out[e] = fs.readFileSync(path.join(target, e), 'utf8');
    }
    return out;
  };
  let overlayTickets: unknown[] = [];
  let overlayChat: Json | null = null;
  try {
    if (sc.tracker) overlayTickets = loadYaml<{ tickets?: unknown[] }>(path.join(dir, sc.tracker)).tickets ?? [];
  } catch {
    /* a broken overlay loads as empty */
  }
  try {
    if (sc.chat) overlayChat = loadYaml<ChatChannel>(path.join(dir, sc.chat)) as Json;
  } catch {
    /* a broken overlay loads as empty */
  }
  return {
    ...card,
    backendBugs: sc.backend?.bugs ?? [],
    webBugs: sc.surfaces?.web?.bugs ?? [],
    mobileBugs: sc.surfaces?.mobile?.bugs ?? [],
    overlay: { tickets: overlayTickets, chat: overlayChat, docs: readMd(sc.docs), designs: readMd(sc.designs) },
  };
}

// ---------------------------------------------------------------- the custom scenario save

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9-]*\.md$/;

// Fill a ticket's optional fields with the defaults the phase defines, so the
// ticket shows up at the scenario clock. Returns problems, never throws.
function fillTicket(raw: Json, clockIso: string, statuses: string[]): { ticket?: Ticket; problems: string[] } {
  const bad: string[] = [];
  const key = typeof raw.key === 'string' ? raw.key : '';
  const summary = typeof raw.summary === 'string' ? raw.summary : '';
  const status = typeof raw.status === 'string' ? raw.status : '';
  if (!key) bad.push('a ticket is missing "key"');
  else if (!/^TM-\d+$/.test(key)) bad.push(`invalid ticket key: ${key}`);
  if (!summary) bad.push(`ticket ${key || '(no key)'} is missing "summary"`);
  if (!status) bad.push(`ticket ${key || '(no key)'} is missing "status"`);
  else if (!statuses.includes(status)) bad.push(`ticket ${key || '(no key)'}: status "${status}" is not one of the tracker's statuses`);
  const created = new Date(Date.parse(clockIso) - 3_600_000).toISOString();
  for (const c of (raw.comments ?? []) as Json[]) {
    if (!isDate(String(c.at ?? ''))) bad.push(`ticket ${key || '(no key)'}: a comment has no valid "at"`);
    if (!c.author || !c.body) bad.push(`ticket ${key || '(no key)'}: a comment is missing "author" or "text"`);
    if (!c.id) c.id = `c-${crypto.randomBytes(3).toString('hex')}`;
  }
  for (const h of (raw.history ?? []) as Json[]) {
    if (!isDate(String(h.at ?? ''))) bad.push(`ticket ${key || '(no key)'}: a history entry has no valid "at"`);
    if (!h.field) bad.push(`ticket ${key || '(no key)'}: a history entry is missing "field"`);
  }
  if (bad.length) return { problems: bad };
  const ticket: Ticket = {
    ...(raw as unknown as Ticket),
    key,
    summary,
    status,
    type: typeof raw.type === 'string' && raw.type ? raw.type : 'task',
    priority: typeof raw.priority === 'string' && raw.priority ? raw.priority : 'medium',
    created_at: isDate(String(raw.created_at ?? '')) ? String(raw.created_at) : created,
    initial_status: typeof raw.initial_status === 'string' && raw.initial_status ? raw.initial_status : status,
    updated_at: isDate(String(raw.updated_at ?? '')) ? String(raw.updated_at) : created,
  };
  return { ticket, problems: [] };
}

// Validate the whole custom scenario, write it only when everything is valid
// (a staging folder is removed on failure, so nothing half-written remains),
// and answer with the saved scenario's detail shape.
function saveCustom(body: Json): { code: number; body: Json } {
  const list: string[] = [];
  const name = typeof body.name === 'string' ? body.name : '';
  if (!NAME_RE.test(name)) list.push(`invalid scenario name: "${name}" (lowercase letters, digits and dashes, 2-42 characters)`);
  const clockIso = isDate(String(body.clock ?? '')) ? new Date(String(body.clock)).toISOString() : '';
  if (!clockIso) list.push(`invalid clock: ${String(body.clock ?? '(missing)')}`);
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (!description) list.push('missing description');
  // the name must not be a repository scenario's name
  if (name && findScenario(name, scenariosDir())) {
    list.push(`"${name}" is the name of a repository scenario; choose another name`);
  }
  const bugsRaw = (body.bugs ?? {}) as Json;
  const modes = (body.modes ?? []) as string[];
  const integrations = (body.integrations ?? {}) as Json;
  for (const group of ['backend', 'web', 'mobile'] as const) {
    const arr = (bugsRaw[group] ?? []) as unknown[];
    if (!Array.isArray(arr) || arr.some((b) => typeof b !== 'string')) list.push(`bugs.${group} must be a list of ids`);
  }
  if (!Array.isArray(modes) || modes.some((m) => typeof m !== 'string')) list.push('modes must be a list of ids');
  const integrationModes: Record<string, string> = {};
  for (const i of INTEGRATIONS) {
    const mode = typeof integrations[i] === 'string' ? (integrations[i] as string) : 'none';
    const allowed = { payment: PAYMENT_MODES, sellers: SELLERS_MODES, shipping: SHIPPING_MODES }[i];
    if (!allowed.includes(mode)) list.push(`integrations.${i} mode "${mode}" is not one of: ${allowed.join(', ')}`);
    integrationModes[i] = mode;
  }

  // tickets: shape + defaults, validated one by one as tickets (not as the
  // merged tracker: overriding a base ticket is allowed, and the merge appends
  // the base ticket's history after the overlay's own fields - the overlay's
  // tickets must be valid, the merged result may look "out of order" by design)
  const base = loadTracker();
  const ticketsIn = (body.tickets ?? []) as Json[];
  const filled: Ticket[] = [];
  if (!Array.isArray(ticketsIn)) list.push('tickets must be a list');
  const seenKeys = new Set<string>();
  for (const t of Array.isArray(ticketsIn) ? ticketsIn : []) {
    if (!t || typeof t !== 'object') {
      list.push('a ticket is not an object');
      continue;
    }
    const { ticket, problems: bad } = fillTicket(t as Json, clockIso || new Date().toISOString(), base.statuses);
    if (!ticket) {
      list.push(...bad);
      continue;
    }
    const dup = seenKeys.has(ticket.key) ? [`duplicate ticket key in the overlay: ${ticket.key}`] : [];
    seenKeys.add(ticket.key);
    const around = validateTracker({ statuses: base.statuses, sprints: base.sprints, tickets: [ticket] }).map((p) => `ticket ${ticket.key}: ${p}`);
    if (bad.length || dup.length || around.length) {
      list.push(...bad, ...dup, ...around);
      continue;
    }
    filled.push(ticket);
  }

  // chat: one channel, every message complete
  const chat = body.chat === null || body.chat === undefined ? null : (body.chat as Json);
  if (chat !== null) {
    if (typeof chat.channel !== 'string' || !chat.channel.trim()) list.push('the chat overlay needs a channel name');
    const msgs = (chat.messages ?? []) as Json[];
    if (!Array.isArray(msgs)) list.push('chat.messages must be a list');
    for (const m of Array.isArray(msgs) ? msgs : []) {
      if (!isDate(String(m.at ?? '')) || !m.author || !m.text) list.push('a chat message needs "at", "author" and "text"');
    }
  }

  // documents and designs: plain <name>.md files
  const docsIn = (body.docs ?? {}) as Record<string, unknown>;
  const designsIn = (body.designs ?? {}) as Record<string, unknown>;
  for (const [label, obj] of [['docs', docsIn], ['designs', designsIn]] as const) {
    for (const [file, text] of Object.entries(obj ?? {})) {
      if (!FILE_RE.test(file)) list.push(`${label}: invalid file name "${file}" (plain <name>.md, no slashes)`);
      else if (typeof text !== 'string') list.push(`${label}: "${file}" must be text`);
    }
  }

  if (list.length || !name || !clockIso) return { code: 400, body: problems('the custom scenario is not valid', list) };

  // build the scenario.yaml and the overlay files in a staging folder
  const backendBugs = (bugsRaw.backend ?? []) as string[];
  const webBugs = (bugsRaw.web ?? []) as string[];
  const mobileBugs = (bugsRaw.mobile ?? []) as string[];
  const sc: ScenarioFile = {
    name,
    description,
    clock: clockIso,
    backend: { modes, bugs: backendBugs },
    integrations: Object.fromEntries(INTEGRATIONS.map((i) => [i, { mode: integrationModes[i] }])),
    ...(filled.length ? { tracker: 'overlays/tracker.yaml' } : {}),
    ...(chat ? { chat: 'overlays/chat.yaml' } : {}),
    ...(Object.keys(docsIn).length ? { docs: 'overlays/docs' } : {}),
    ...(Object.keys(designsIn).length ? { designs: 'overlays/designs' } : {}),
    surfaces: {
      ...(webBugs.length ? { web: { bugs: webBugs } } : {}),
      ...(mobileBugs.length ? { mobile: { bugs: mobileBugs } } : {}),
    },
  };

  const localDir = scenariosLocalDir();
  fs.mkdirSync(localDir, { recursive: true });
  const staging = path.join(localDir, `.staging-${name}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  try {
    // same formats the repository scenarios use
    fs.mkdirSync(path.join(staging, 'overlays'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'scenario.yaml'), YAML.stringify(sc));
    if (filled.length) fs.writeFileSync(path.join(staging, 'overlays', 'tracker.yaml'), YAML.stringify({ tickets: filled }));
    if (chat) fs.writeFileSync(path.join(staging, 'overlays', 'chat.yaml'), YAML.stringify(chat));
    for (const [label, obj] of [['docs', docsIn], ['designs', designsIn]] as const) {
      if (!Object.keys(obj ?? {}).length) continue;
      fs.mkdirSync(path.join(staging, 'overlays', label), { recursive: true });
      for (const [file, text] of Object.entries(obj)) fs.writeFileSync(path.join(staging, 'overlays', label, file), String(text));
    }

    // the same validators `scenario apply` uses (the tickets were already
    // validated one by one above: the merged tracker may legitimately look
    // out of order when an overlay overrides a base ticket)
    const registry = loadRegistry();
    const all = validateScenario(sc, name, path.join(staging, 'scenario.yaml'), registry);
    if (all.length) return { code: 400, body: problems('the custom scenario is not valid', all) };

    // valid: replace the existing folder wholesale (nothing stale is left)
    const target = path.join(localDir, name);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
    return { code: 200, body: scenarioDetail(name) ?? { ok: true } };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true }); // gone on failure; renamed away on success
  }
}

function deleteCustom(name: string): { code: number; body: Json } {
  if (!NAME_RE.test(name)) return { code: 404, body: { error: `unknown scenario: ${name}` } };
  const repoHit = findScenario(name, scenariosDir());
  if (repoHit) return { code: 400, body: { error: `"${name}" is a repository scenario; only custom scenarios can be deleted` } };
  const target = path.join(scenariosLocalDir(), name);
  if (!fs.existsSync(path.join(target, 'scenario.yaml'))) {
    return { code: 404, body: { error: `unknown scenario: ${name}` } };
  }
  if (readState().scenario === name) {
    return { code: 400, body: { error: `"${name}" is the applied scenario; reset or apply another one first` } };
  }
  // safety: never delete anything outside the custom folder
  const resolved = path.resolve(target);
  if (!resolved.startsWith(path.resolve(scenariosLocalDir()) + path.sep)) {
    return { code: 400, body: { error: 'refusing to delete outside the custom scenarios folder' } };
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  return { code: 200, body: { ok: true, name } };
}

// ---------------------------------------------------------------- the HTTP server

function send(res: http.ServerResponse, code: number, body: Json): void {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function readJson(req: http.IncomingMessage): Promise<Json | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 2_000_000) return null; // too large: refused, not crashed
    chunks.push(c as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Json) : null;
  } catch {
    return null;
  }
}

// A child process, exactly like the CLI runs it: the server never blocks on it.
function runCli(args: string[]): Promise<{ status: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['control/cli.ts', ...args], { cwd: ROOT, env: process.env });
    let out = '';
    child.stdout?.on('data', (d) => (out += d));
    child.stderr?.on('data', (d) => (out += d));
    child.once('error', () => resolve({ status: 1, output: out }));
    child.once('exit', (status) => resolve({ status: status ?? 1, output: out }));
  });
}

// Ask a running backend to reload, exactly as `control scenario apply` does.
async function refreshBackend(): Promise<void> {
  const url = `http://127.0.0.1:${process.env.BE_PORT ?? '4010'}/admin/reset`;
  try {
    await fetch(url, { method: 'POST', signal: AbortSignal.timeout(1500) });
  } catch {
    /* no backend running */
  }
}

async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const route = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();

  // every changing request must prove it comes from this page, on this host
  if (method !== 'GET' && method !== 'HEAD') {
    const header = String(req.headers['x-control-ui'] ?? '');
    const host = String(req.headers.host ?? '').toLowerCase();
    const port = (res.socket?.address() as net.AddressInfo)?.port ?? 0;
    const okHost = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
    if (header !== '1' || !okHost) {
      send(res, 403, { error: 'changing requests need the control UI header and a local host' });
      return;
    }
  }

  if (method === 'GET' && route === '/api/state') {
    send(res, 200, currentState());
    return;
  }

  if (method === 'GET' && route === '/api/scenarios') {
    const cards = listScenarios()
      .map((n) => scenarioCard(n))
      .filter(Boolean);
    send(res, 200, cards as unknown as Json); // a bare array, as the contract says
    return;
  }

  const detailMatch = /^\/api\/scenarios\/([a-z0-9-]+)$/.exec(route);
  if (method === 'GET' && detailMatch) {
    const detail = scenarioDetail(detailMatch[1]);
    if (!detail) send(res, 404, { error: `unknown scenario: ${detailMatch[1]}` });
    else send(res, 200, detail);
    return;
  }

  if (method === 'POST' && route === '/api/scenario/apply') {
    const body = await readJson(req);
    const name = typeof body?.name === 'string' ? body.name : '';
    try {
      const clock = applyScenario(name); // the same validation and clock the CLI applies
      writeState({ ...readState(), scenario: name, clock });
      await refreshBackend();
      send(res, 200, currentState());
    } catch (e) {
      const message = (e as Error).message;
      send(res, 400, problems(`cannot apply "${name}"`, message.split('\n')));
    }
    return;
  }

  if (method === 'POST' && route === '/api/scenario/reset') {
    writeState({ scenario: null, clock: null });
    await refreshBackend();
    send(res, 200, currentState());
    return;
  }

  if (method === 'POST' && route === '/api/clock') {
    const body = await readJson(req);
    if (!body) {
      send(res, 400, { error: 'unreadable JSON body', problems: [] });
      return;
    }
    const st = readState();
    if (typeof body.set === 'string') {
      if (!isDate(body.set)) {
        send(res, 400, { error: `invalid date: ${body.set}`, problems: [] });
        return;
      }
      writeState({ ...st, clock: new Date(body.set).toISOString() });
    } else if (typeof body.advance === 'string') {
      try {
        const ms = parseDuration(body.advance);
        const base = st.clock ? new Date(st.clock) : new Date();
        writeState({ ...st, clock: new Date(base.getTime() + ms).toISOString() });
      } catch (e) {
        send(res, 400, { error: (e as Error).message, problems: [] });
        return;
      }
    } else {
      send(res, 400, { error: 'the body needs "set" (an ISO date) or "advance" (like 30m, 2h, 1d)', problems: [] });
      return;
    }
    send(res, 200, currentState());
    return;
  }

  if (method === 'GET' && route === '/api/registry') {
    const entries = loadRegistry().map((e) => ({
      id: e.id,
      kind: e.kind,
      surface: e.surface,
      summary: e.summary,
      severity: e.severity ?? null,
    }));
    send(res, 200, {
      entries,
      modes: { payment: PAYMENT_MODES, sellers: SELLERS_MODES, shipping: SHIPPING_MODES },
    });
    return;
  }

  if (method === 'GET' && route === '/api/tracker') {
    send(res, 200, { tickets: effectiveTracker().tickets });
    return;
  }

  if (method === 'GET' && route === '/api/chat') {
    send(res, 200, { channels: effectiveChat() });
    return;
  }

  if (method === 'GET' && route === '/api/sources') {
    const eff = effectiveSources();
    if (eff.problems.length) send(res, 400, problems('the sources of the applied scenario are not valid', eff.problems));
    else send(res, 200, { docs: eff.docs, designs: eff.designs });
    return;
  }

  if (method === 'POST' && route === '/api/custom') {
    const body = await readJson(req);
    if (!body) {
      send(res, 400, { error: 'unreadable JSON body', problems: [] });
      return;
    }
    const r = saveCustom(body);
    send(res, r.code, r.body);
    return;
  }

  const deleteMatch = /^\/api\/custom\/([a-z0-9-]+)$/.exec(route);
  if (method === 'DELETE' && deleteMatch) {
    const r = deleteCustom(deleteMatch[1]);
    send(res, r.code, r.body);
    return;
  }

  if (method === 'GET' && route === '/api/stack') {
    const cli = await runCli(['stack', 'status']);
    let running = false;
    let ports: Record<string, number> = {};
    try {
      const parsed = JSON.parse(cli.output.slice(cli.output.indexOf('{'))) as { running?: boolean; ports?: Record<string, number> };
      running = Boolean(parsed.running);
      ports = parsed.ports ?? {};
    } catch {
      /* no stack record: everything is down */
    }
    const services = await Promise.all(
      (['be', 'payment', 'sellers', 'shipping', 'web'] as const).map(async (name) => {
        const port = ports[name];
        let up = false;
        if (port) {
          const url = name === 'web' ? `http://127.0.0.1:${port}/` : `http://127.0.0.1:${port}/health`;
          try {
            up = (await fetch(url, { signal: AbortSignal.timeout(800) })).ok;
          } catch {
            up = false;
          }
        }
        return { name, up };
      }),
    );
    send(res, 200, { running, services });
    return;
  }

  if (method === 'POST' && route === '/api/stack') {
    const body = await readJson(req);
    const action = body?.action;
    if (action !== 'start' && action !== 'stop') {
      send(res, 400, { error: 'the action must be "start" or "stop"', problems: [] });
      return;
    }
    const cli = await runCli(['stack', action]);
    send(res, cli.status === 0 ? 200 : 500, { ok: cli.status === 0, output: cli.output.trim().split('\n').slice(-6).join('\n') });
    return;
  }

  send(res, 404, { error: `no such route: ${method} ${route}`, problems: [] });
}

// The static route: only the three UI files, nothing else (no traversal).
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

export async function startUi(portArg: number): Promise<number> {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${portArg}`);
    const route = url.pathname;
    // the static files: an exact whitelist; everything else falls through to 404
    const statik = STATIC[route];
    if (statik && (req.method === 'GET' || req.method === 'HEAD')) {
      const text = fs.readFileSync(path.join(UI_DIR, statik.file));
      res.writeHead(200, { 'content-type': statik.type, 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : text);
      return;
    }
    if (route.startsWith('/api/')) {
      api(req, res, url).catch((e) => {
        try {
          send(res, 500, { error: `the server hit an error: ${(e as Error).message}`, problems: [] });
        } catch {
          /* the response was already gone */
        }
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  srv.on('clientError', (_err, socket) => socket.end('HTTP/1.1 400 bad request\r\n\r\n'));

  return await new Promise<number>((resolve) => {
    srv.once('error', (e) => {
      const err = e as NodeJS.ErrnoException;
      if (err.code === 'EADDRINUSE') {
        console.error(`port ${portArg} is busy (the UI needs it); stop what holds it or pass --port <n>`);
        resolve(3);
      } else {
        console.error(`the UI could not start: ${err.message}`);
        resolve(1);
      }
    });
    srv.listen(portArg, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      console.log(`UI http://127.0.0.1:${port}`); // the first stdout line, as promised
      const stop = (sig: string) => {
        console.error(`closing (${sig})`);
        srv.closeAllConnections?.();
        srv.close(() => resolve(0));
        setTimeout(() => resolve(0), 1500).unref?.();
      };
      process.once('SIGINT', () => stop('SIGINT'));
      process.once('SIGTERM', () => stop('SIGTERM'));
    });
  });
}
