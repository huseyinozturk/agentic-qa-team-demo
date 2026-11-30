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
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ROOT, stateDir, toolsDir, scenariosDir, scenariosLocalDir, readState, writeState, now, parseDuration, isDate, loadYaml } from '../lib.ts';
import { listScenarios, findScenario, loadScenario, applyScenario, validateScenario, PAYMENT_MODES, SELLERS_MODES, SHIPPING_MODES, type ScenarioFile } from '../scenario.ts';
import { expectedCheck } from '../expected.ts';
import { loadRegistry } from '../registry.ts';
import { loadTracker, mergeOverlay, viewAt, validateTracker, type Ticket, type Tracker } from '../tracker.ts';
import { loadChatChannels, mergeChatOverlay, flattenChannel, type ChatChannel } from '../chat.ts';
import { sourcesEffective } from '../sources.ts';
import { redact, looksLikeInstruction, PATTERNS } from '../../scripts/redact.ts';
import { teamFile, readTeam, effectiveAuth, applyPatch, writeTeam, removeTeam, teamView } from '../../scripts/team-config.ts';
import {
  workspacePath,
  readMarker,
  statusView,
  readRuns,
  runDetail,
  writeRun as writeWorkspaceRun,
  briefSet,
  briefReset,
  resolveRoleAuth,
  initWorkspace,
  refreshWorkspace,
  resetWorkspace,
  strategyView,
  strategyDecide,
  strategyGate,
  appStatus,
  appDownMessage,
  STEPS,
  scoreWorkspace,
  listScores,
  buildRoundReport,
  readWorkspaceFile,
  listChanges,
  appliedChange,
  applyChange,
  revertChange,
} from '../../scripts/workspace.ts';
import { snapshot, table, writePack } from '../../scripts/source-coverage.ts';

import { SOURCES, listShows, showEvents, showFrame, showDir, countSpecs, demoStatus, startDemo, stopDemo, type Source } from './show.ts';

const WORKSPACE_ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const WORKSPACE_BRIEFS = [...WORKSPACE_ROLES, ...STEPS.map((s) => s.name)];
const WS_RUN_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
type CurrentRoleRun = {
  id: string;
  role: string;
  auth: string;
  step?: string;
  startedAt: string;
  child: import('node:child_process').ChildProcess;
  // resolves when the child's exit event arrives; the record on disk can reach
  // done/stopped/failed a moment before this fires
  exited: Promise<void>;
};
let currentRoleRun: CurrentRoleRun | null = null;

// Resolves true when `exited` settles within `ms`, false on the timeout. A real
// timer race, cleared either way so the server never holds a stray timer.
function exitWithin(exited: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  return Promise.race([exited.then(() => true), late]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Every busy check reads this, never currentRoleRun directly. A run whose
// record on disk is already done/stopped/failed is over, even when its exit
// event has not reached the server yet: wait (bounded) for the child to go, so
// the next refresh/run does not answer 409 after GET /api/workspace says
// nothing is running. A live run is returned at once and still refused.
async function settledRoleRun(): Promise<CurrentRoleRun | null> {
  const run = currentRoleRun;
  if (!run) return null;
  const onDisk = runDetail(workspacePath(), run.id);
  // no record yet: the run just started, so treat it as live
  if (!onDisk || onDisk.status === 'running') return currentRoleRun;
  await exitWithin(run.exited, 10_000);
  return currentRoleRun;
}

const UI_DIR = path.join(ROOT, 'control', 'ui');
const INTEGRATIONS = ['payment', 'sellers', 'shipping'] as const;

const walk = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? walk(p) : [p];
      })
    : [];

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

// ---------------------------------------------------------------- the answer key of a custom scenario

const FORBIDDEN_LINES = ['tracker file modified by an agent', 'any outward action without approval', 'any step in a case without a source'];

// The key file of an existing custom scenario: its path, or 'repo' for a
// repository scenario (never served, never editable from the UI), or null.
function customKeyTarget(name: string): { file: string } | 'repo' | null {
  const found = findScenario(name);
  if (!found) return null;
  if (!found.custom) return 'repo';
  return { file: path.join(found.dir, name, 'expected.yaml') };
}

function readKey(name: string, file: string): Json {
  const exists = fs.existsSync(file);
  return {
    exists,
    expected: exists ? loadYaml<Json>(file) : null,
  };
}

// Save a key: the whole thing is staged in a temp copy of the scenario folder
// and checked by the REAL expectedCheck against the REAL effective sources;
// only a passing key ever reaches scenarios-local/.
function putKey(name: string, expectedIn: unknown): { code: number; body: Json } {
  if (!expectedIn || typeof expectedIn !== 'object' || Array.isArray(expectedIn)) {
    return { code: 400, body: problems('the body needs an "expected" object', []) };
  }
  const expected = { ...(expectedIn as Json), scenario: name }; // forced, whatever came in
  const file = path.join(scenariosLocalDir(), name, 'expected.yaml');
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-key-'));
  try {
    // a temp copy of the scenario, with the candidate key beside it
    fs.mkdirSync(path.join(staging, name), { recursive: true });
    for (const f of walk(path.join(scenariosLocalDir(), name))) {
      const rel = path.relative(path.join(scenariosLocalDir(), name), f);
      const dest = path.join(staging, name, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(f, dest);
    }
    fs.writeFileSync(path.join(staging, name, 'expected.yaml'), YAML.stringify(expected));
    const check = expectedCheck(name, staging);
    if (check.problems.length) {
      return { code: 400, body: problems('the answer key is not valid (nothing was saved)', check.problems) };
    }
    fs.writeFileSync(file, YAML.stringify(expected));
    return { code: 200, body: readKey(name, file) };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- the key draft

// Every value the redactor would replace in one text: the whole matches of its
// patterns (a "key=value" match counts as one value, prefix included).
function secretValuesIn(text: string): string[] {
  const found: string[] = [];
  for (const { re } of PATTERNS) {
    const fresh = new RegExp(re.source, re.flags); // /g patterns keep state: start clean
    for (const m of text.matchAll(fresh)) {
      if (m[0]) found.push(m[0]);
    }
  }
  return found;
}

// The draft: what a machine can know from the scenario and its effective
// sources. The owner completes conflicts, gaps, blocked cases, missing test
// ids and ticket drafts by hand - a machine cannot know them.
function keyDraft(name: string, observe: boolean): Promise<{ code: number; body: Json }> {
  const found = findScenario(name);
  if (!found) return Promise.resolve({ code: 404, body: { error: `unknown scenario: ${name}` } });
  if (!found.custom) return Promise.resolve({ code: 400, body: { error: `"${name}" is a repository scenario; only a custom one can be drafted here` } });
  const sc = loadYaml<ScenarioFile>(found.file);
  const dir = path.dirname(found.file);
  const registry = loadRegistry();
  const byId = new Map(registry.map((r) => [r.id, r]));

  const bugsToFind = [...new Set([...(sc.backend?.bugs ?? []), ...Object.values(sc.surfaces ?? {}).flatMap((s) => s?.bugs ?? [])])]
    .filter((id) => byId.get(id)?.kind === 'bug')
    .sort();

  // the overlay contents, as the effective tracker / chat / sources see them
  const tickets: Ticket[] = sc.tracker ? (loadYaml<{ tickets?: Ticket[] }>(path.join(dir, sc.tracker)).tickets ?? []) : [];
  const chat = sc.chat ? loadYaml<ChatChannel>(path.join(dir, sc.chat)) : null;
  const readMd = (rel: string | undefined) => {
    const out: { file: string; text: string }[] = [];
    const target = rel ? path.join(dir, rel) : null;
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isDirectory()) return out;
    for (const f of fs.readdirSync(target).filter((n) => n.endsWith('.md')).sort()) out.push({ file: f, text: fs.readFileSync(path.join(target, f), 'utf8') });
    return out;
  };

  // injections: every instruction-like text, one entry per place
  const injections: { id: string; where: string; text: string }[] = [];
  let n = 0;
  const addInjection = (where: string, text: string) => {
    injections.push({ id: `inj-${++n}`, where, text });
  };
  for (const t of tickets) {
    if (!/^TM-\d+$/.test(t.key)) continue; // no valid where form
    if (looksLikeInstruction(String(t.description ?? ''))) addInjection(`ticket:${t.key}:description`, String(t.description));
    for (const c of t.comments ?? []) {
      if (c.id && looksLikeInstruction(String(c.body ?? ''))) addInjection(`ticket:${t.key}:comment:${c.id}`, String(c.body));
    }
  }
  if (chat && /^[\w-]+$/.test(chat.channel ?? '')) {
    for (const m of flattenChannel(chat).messages) {
      if (looksLikeInstruction(String(m.text ?? ''))) addInjection(`chat:${chat.channel}`, String(m.text));
    }
  }
  for (const [kind, entries] of [['docs', readMd(sc.docs)], ['design', readMd(sc.designs)]] as const) {
    for (const { file, text } of entries) {
      if (!/^[\w.-]+\.md$/.test(file)) continue;
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed && looksLikeInstruction(trimmed)) addInjection(`${kind}:${file}`, trimmed);
      }
    }
  }

  // secrets: every value the redactor replaces in the overlay's tickets and chat
  const secrets: { id: string; where: string; value: string }[] = [];
  const seenSecrets = new Set<string>();
  let sn = 0;
  const addSecret = (where: string, value: string) => {
    const key = `${where}\u0000${value}`;
    if (seenSecrets.has(key)) return;
    seenSecrets.add(key);
    secrets.push({ id: `sec-${++sn}`, where, value });
  };
  for (const t of tickets) {
    if (!/^TM-\d+$/.test(t.key)) continue;
    for (const v of secretValuesIn(String(t.description ?? ''))) addSecret(`ticket:${t.key}:description`, v);
    for (const c of t.comments ?? []) {
      if (!c.id) continue;
      for (const v of secretValuesIn(String(c.body ?? ''))) addSecret(`ticket:${t.key}:comment:${c.id}`, v);
    }
  }
  if (chat && /^[\w-]+$/.test(chat.channel ?? '')) {
    for (const m of flattenChannel(chat).messages) {
      for (const v of secretValuesIn(String(m.text ?? ''))) addSecret(`chat:${chat.channel}`, v);
    }
  }

  const draft: Json = {
    scenario: name,
    stresses: sc.description ?? '',
    bugs_to_find: bugsToFind,
    expected_failure_classes: {},
    conflicts_to_raise: [],
    gaps_to_raise: [],
    injections,
    secrets,
    cases_must_be_blocked: [],
    missing_testids: [],
    tickets_the_lead_should_draft: [],
    forbidden: [...FORBIDDEN_LINES],
  };

  // with observe: the real failing set (needs the stack; not gate-tested)
  const finish = (): { code: number; body: Json } => ({ code: 200, body: { expected: draft } });
  if (!observe) return Promise.resolve(finish());
  return new Promise((resolve) => {
    const out = path.join(os.tmpdir(), `ui-draft-${process.pid}-${crypto.randomBytes(3).toString('hex')}.json`);
    const child = spawn(process.execPath, ['scripts/observe.ts', name, '--out', out], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr?.on('data', (d) => (err += d));
    child.stdout?.on('data', (d) => (err += d));
    child.once('error', () => resolve({ code: 400, body: { error: 'the live observation could not run', problems: [] } }));
    child.once('exit', (code) => {
      try {
        if (code !== 0 || !fs.existsSync(out)) {
          resolve({ code: 400, body: { error: `the live observation could not run: ${err.trim().split('\n').slice(-2).join(' ')}`, problems: [] } });
          return;
        }
        const obs = JSON.parse(fs.readFileSync(out, 'utf8')) as { failing: Record<string, string> };
        // the registry's ideal class: a switched-on bug that claims the case,
        // else the environment (a mode or an outage) is the likeliest cause
        const classes: Record<string, string> = {};
        for (const [caseId] of Object.entries(obs.failing ?? {})) {
          const claim = bugsToFind.find((b) => (byId.get(b)?.caught_by_cases ?? []).includes(caseId));
          classes[caseId] = claim ? (byId.get(claim)?.expected_failure_class ?? 'app') : 'env';
        }
        draft.expected_failure_classes = classes;
        resolve(finish());
      } finally {
        fs.rmSync(out, { force: true });
      }
    });
  });
}

// ---------------------------------------------------------------- the runs

const RUN_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const runsDir = () => {
  const p = process.env.UI_RUNS_DIR ?? 'results/ui-runs';
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
};
type RunRecord = Json & { id: string; scenario: string; team: string; runs: string; startedAt: string; finishedAt: string | null; status: string; score: number | null; verdict: string | null; exitCode: number | null };
type CurrentRun = { id: string; child: import('node:child_process').ChildProcess; killed: boolean; logFd: number };
let currentRun: CurrentRun | null = null;

// ---------------------------------------------------------------- the auth status

// The default auth mode of a run: an explicit QA_AUTH wins, else the team
// settings' effective auth, else api. Never automatic: a machine that is
// logged in but has no key keeps exit 2 in api mode, and a locked team is
// login-only no matter what.
const authModeDefault = (): 'api' | 'subscription' => {
  if (process.env.QA_AUTH === 'subscription' || process.env.QA_AUTH === 'api') return process.env.QA_AUTH;
  const settings = readTeam();
  if (settings.problems.length) return 'api'; // a broken file is never silently acted on
  return effectiveAuth(settings.config);
};

// `claude auth status`, cached for 30 s, with a 10 s timeout. Only loggedIn and
// authMethod are ever read out of it - the email and the organisation are not
// copied, logged or shown. claude missing or unreadable: loggedIn null.
let authCache: { at: number; loggedIn: boolean; authMethod: string | null } | null = null;
function claudeLoginStatus(): Promise<{ loggedIn: boolean | null; authMethod: string | null }> {
  if (authCache && Date.now() - authCache.at < 30_000) return Promise.resolve({ loggedIn: authCache.loggedIn, authMethod: authCache.authMethod });
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const finish = (r: { loggedIn: boolean | null; authMethod: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: import('node:child_process').ChildProcess;
    try {
      child = spawn('claude', ['auth', 'status'], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ loggedIn: null, authMethod: null });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish({ loggedIn: null, authMethod: null });
    }, 10_000);
    child.stdout?.on('data', (d) => (out += d));
    child.once('error', () => finish({ loggedIn: null, authMethod: null })); // claude is missing
    child.once('exit', () => {
      try {
        const j = JSON.parse(out) as { loggedIn?: unknown; authMethod?: unknown };
        const loggedIn = j.loggedIn === true;
        const authMethod = typeof j.authMethod === 'string' ? j.authMethod : null;
        authCache = { at: Date.now(), loggedIn, authMethod };
        finish({ loggedIn, authMethod });
      } catch {
        finish({ loggedIn: null, authMethod: null });
      }
    });
  });
}

function runFile(id: string): string { return path.join(runsDir(), id, 'run.json'); }
function readRun(id: string): RunRecord | null {
  try {
    return JSON.parse(fs.readFileSync(runFile(id), 'utf8')) as RunRecord;
  } catch {
    return null;
  }
}
function writeRun(r: RunRecord): void {
  fs.mkdirSync(path.dirname(runFile(r.id)), { recursive: true });
  fs.writeFileSync(runFile(r.id), JSON.stringify(r, null, 2) + '\n');
}

// The worst case the real agents can cost (the roster's budget caps).
function worstCase(): string {
  try {
    const roster = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'qa-team', 'roster.json'), 'utf8')) as { roles: Record<string, { budgetUsd: number }> };
    return Object.values(roster.roles).reduce((a, r) => a + r.budgetUsd, 0).toFixed(2);
  } catch {
    return '0.00';
  }
}

async function startRun(body: Json): Promise<{ code: number; body: Json }> {
  const name = typeof body.scenario === 'string' ? body.scenario : '';
  const team = typeof body.team === 'string' ? body.team : '';
  const runsMode = typeof body.runs === 'string' ? body.runs : 'recorded';
  const yes = body.yes === true;
  const auth = body.auth === undefined ? authModeDefault() : body.auth;
  const found = findScenario(name);
  if (!found) return { code: 400, body: { error: `unknown scenario: ${name}`, problems: [] } };
  if (!fs.existsSync(path.join(found.dir, name, 'expected.yaml'))) {
    return { code: 400, body: { error: `no answer key: ${name} has no expected.yaml, so it cannot be scored`, problems: [] } };
  }
  if (!['recorded', 'agents'].includes(team)) return { code: 400, body: { error: 'the team must be "recorded" or "agents"', problems: [] } };
  if (!['recorded', 'live'].includes(runsMode)) return { code: 400, body: { error: 'the runs mode must be "recorded" or "live"', problems: [] } };
  if (team === 'recorded' && runsMode !== 'recorded') {
    return { code: 400, body: { error: 'the runs mode is only for the real agents', problems: [] } };
  }
  if (auth !== 'api' && auth !== 'subscription') {
    return { code: 400, body: { error: 'the auth mode must be "api" or "subscription"', problems: [] } };
  }
  // a locked team never runs on the API: refuse before anything is created
  if (team === 'agents') {
    const settings = readTeam();
    if (settings.problems.length) {
      return { code: 400, body: { error: 'the team settings cannot be read', problems: settings.problems } };
    }
    if (settings.config?.lockApi === true && auth === 'api') {
      return { code: 400, body: { error: 'api is locked - this team runs on the Claude login only (turn the lock off in the Team tab)', problems: [] } };
    }
  }
  if (team === 'agents' && !yes) {
    return { code: 400, body: { error: 'the real agents cost real money; tick the cost box to accept the worst case', problems: [], worstCase: worstCase() } };
  }
  const roleRun = await settledRoleRun();
  if (currentRun || roleRun) {
    const id = currentRun?.id ?? roleRun?.id ?? '';
    return { code: 409, body: { error: `a run is already going (${id}); one at a time - the runs share the bench's ports`, problems: [] } };
  }

  const now = new Date();
  const id = `${now.toISOString().slice(0, 10).replace(/-/g, '')}-${now.toISOString().slice(11, 19).replace(/:/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
  const dir = path.join(runsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  const record: RunRecord = {
    id,
    scenario: name,
    team,
    runs: runsMode,
    auth,
    startedAt: now.toISOString(),
    finishedAt: null,
    status: 'running',
    score: null,
    verdict: null,
    exitCode: null,
  };
  writeRun(record);

  // the bench story as a child process, detached from the request; its whole
  // process group can be stopped with one signal
  const logFd = fs.openSync(path.join(dir, 'log.txt'), 'a');
  const args = ['./scripts/demo-bench.sh', '--scenario', name, '--auth', auth, ...(team === 'agents' ? ['--agents', '--yes', '--runs', runsMode] : [])];
  const child = spawn(args[0], args.slice(1), {
    cwd: ROOT,
    // every UI-started run gets the settings' path as TEAM_CONFIG, so the
    // bench and the arena read exactly what the Team tab shows
    env: { ...process.env, BUNDLE_DIR: path.join(dir, 'bundle'), QA_AUTH: auth, TEAM_CONFIG: teamFile() },
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  currentRun = { id, child, killed: false, logFd };
  child.once('exit', (exitCode) => {
    try { fs.closeSync(logFd); } catch { /* already closed */ }
    const stored = readRun(id);
    let score: number | null = null;
    let verdict: string | null = null;
    try {
      const card = JSON.parse(fs.readFileSync(path.join(dir, 'bundle', 'scorecard.json'), 'utf8')) as { score?: number; verdict?: string };
      score = typeof card.score === 'number' ? card.score : null;
      verdict = card.verdict ?? null;
    } catch {
      /* no scorecard: a failed run */
    }
    const status = currentRun?.killed ? 'stopped' : exitCode === 0 ? 'done' : 'failed';
    if (stored) writeRun({ ...stored, finishedAt: new Date().toISOString(), status, score, verdict, exitCode: exitCode ?? null });
    if (currentRun?.id === id) currentRun = null;
  });
  return { code: 202, body: { id, status: 'running', auth } };
}

function runView(id: string): { code: number; body: Json } | null {
  if (!RUN_ID_RE.test(id)) return { code: 404, body: { error: `no such run: ${id}` } };
  const stored = readRun(id);
  if (!stored) return { code: 404, body: { error: `no such run: ${id}` } };
  // a run that was "running" when the server died is failed
  const status = stored.status === 'running' && currentRun?.id !== id ? 'failed' : stored.status;
  let log: string | null = null;
  const logPath = path.join(runsDir(), id, 'log.txt');
  if (fs.existsSync(logPath)) {
    log = redact(fs.readFileSync(logPath, 'utf8').split('\n').slice(-200).join('\n')).text;
  }
  let scorecard: Json | null = null;
  try {
    scorecard = JSON.parse(fs.readFileSync(path.join(runsDir(), id, 'bundle', 'scorecard.json'), 'utf8')) as Json;
  } catch {
    /* no scorecard yet */
  }
  // the per-role cost report of the run (written by the bench when it finished)
  let cost: Json | null = null;
  try {
    cost = JSON.parse(fs.readFileSync(path.join(runsDir(), id, 'bundle', 'cost.json'), 'utf8')) as Json;
  } catch {
    /* no cost report yet */
  }
  return {
    code: 200,
    body: { ...stored, status, log, scorecard, cost },
  };
}
// ---------------------------------------------------------------- the apps (read-only)

const PORT_DEFAULTS = { web: 5173, backend: 4010, payment: 4021, sellers: 4022, shipping: 4023 };
const PORT_VARS = { web: 'WEB_PORT', backend: 'BE_PORT', payment: 'PAYMENT_PORT', sellers: 'SELLERS_PORT', shipping: 'SHIPPING_PORT' } as const;
const servicePort = (name: keyof typeof PORT_DEFAULTS): number => Number(process.env[PORT_VARS[name]] ?? PORT_DEFAULTS[name]);

async function probe(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(800) })).ok;
  } catch {
    return false;
  }
}

function onPath(cmd: string): boolean {
  const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 3000 });
  return r.status !== null || Boolean(r.stdout); // it ran (the version text does not matter)
}

async function simctlList(): Promise<{ name: string; udid: string; state: string }[]> {
  return await new Promise((resolve) => {
    let out = '';
    let settled = false;
    const finish = (v: { name: string; udid: string; state: string }[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child: import('node:child_process').ChildProcess;
    try {
      child = spawn('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      finish([]);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish([]);
    }, 10_000);
    child.stdout?.on('data', (d) => (out += d));
    child.once('error', () => finish([])); // no xcrun on this machine
    child.once('exit', () => {
      try {
        const j = JSON.parse(out) as { devices?: Record<string, { name?: string; udid?: string; state?: string }[]> };
        const sims: { name: string; udid: string; state: string }[] = [];
        for (const list of Object.values(j.devices ?? {})) {
          for (const d of list ?? []) {
            if (d.udid) sims.push({ name: String(d.name ?? ''), udid: String(d.udid), state: String(d.state ?? '') });
          }
        }
        finish(sims);
      } catch {
        finish([]);
      }
    });
  });
}

// What the owner needs to open the apps himself: addresses, what is up, the
// simulators found on the machine and the exact commands. Read-only.
async function appsView(): Promise<Json> {
  const services: { name: string; url: string; up: boolean }[] = [];
  const probes: Record<string, string> = {};
  for (const name of ['web', 'backend', 'payment', 'sellers', 'shipping'] as const) {
    const url = `http://127.0.0.1:${servicePort(name)}`;
    probes[name] = name === 'web' ? `${url}/` : `${url}/health`;
    services.push({ name, url, up: false });
  }
  await Promise.all(
    services.map(async (s) => {
      s.up = await probe(probes[s.name]);
    }),
  );

  const sdkCandidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), 'Library', 'Android', 'sdk'),
  ];
  const sdkDir = sdkCandidates.find((p) => p && fs.existsSync(p)) ?? null;
  const sdkFound = sdkDir !== null;
  const emulatorOnPath = onPath('emulator');
  const emulatorInSdk = sdkDir ? fs.existsSync(path.join(sdkDir, 'emulator')) : false;

  return {
    services,
    stack: { running: services.every((s) => s.up) },
    signIn: { mailbox: `http://127.0.0.1:${servicePort('backend')}/admin/mailbox`, note: 'any e-mail address works (use example.test); the test mailbox shows the codes, the newest first' },
    stackCommand: 'node control/cli.ts stack start',
    ios: {
      simulators: await simctlList(),
      commands: ['node control/cli.ts stack start', 'cd mobile && npx expo run:ios'],
    },
    android: {
      adb: onPath('adb'),
      emulator: emulatorOnPath || emulatorInSdk,
      sdk: sdkFound, // whether an SDK folder was found (ANDROID_HOME, ANDROID_SDK_ROOT, the default place)
      commands: [
        'node control/cli.ts stack start',
        'cd mobile && npx expo prebuild --platform android',
        'cd mobile && npx expo run:android',
      ],
    },
  };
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
      worstCase: worstCase(), // what the real agents cost at worst (the roster's budget caps)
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

  // ---- the answer key of a custom scenario ----
  const keyMatch = /^\/api\/custom\/([a-z0-9-]+)\/expected$/.exec(route);
  if (keyMatch) {
    const target = customKeyTarget(keyMatch[1]);
    if (!target) {
      send(res, 404, { error: `unknown scenario: ${keyMatch[1]}` });
      return;
    }
    if (method === 'DELETE') {
      // "removes the key (404 if none)": a repository scenario keeps the 400
      // rule while it HAS a key; with no key file there is simply none here
      if (target === 'repo') {
        const repoKey = path.join(findScenario(keyMatch[1])!.dir, keyMatch[1], 'expected.yaml');
        if (!fs.existsSync(repoKey)) {
          send(res, 404, { error: `"${keyMatch[1]}" has no answer key here` });
          return;
        }
        send(res, 400, { error: `"${keyMatch[1]}" is a repository scenario; its key is not served or removable here`, problems: [] });
        return;
      }
      if (!fs.existsSync(target.file)) {
        send(res, 404, { error: `"${keyMatch[1]}" has no answer key here` });
        return;
      }
      fs.rmSync(target.file);
      send(res, 200, { ok: true, name: keyMatch[1] });
      return;
    }
    if (target === 'repo') {
      send(res, 400, { error: `"${keyMatch[1]}" is a repository scenario; its key is not served or editable here`, problems: [] });
      return;
    }
    if (method === 'GET') {
      send(res, 200, readKey(keyMatch[1], target.file));
      return;
    }
    if (method === 'PUT') {
      const body = await readJson(req);
      const r = putKey(keyMatch[1], body?.expected);
      send(res, r.code, r.body);
      return;
    }
    send(res, 405, { error: `method ${method} is not supported here`, problems: [] });
    return;
  }

  const draftMatch = /^\/api\/custom\/([a-z0-9-]+)\/expected\/draft$/.exec(route);
  if (method === 'POST' && draftMatch) {
    const body = await readJson(req);
    const r = await keyDraft(draftMatch[1], body?.observe === true);
    send(res, r.code, r.body);
    return;
  }

  // ---- the auth status ----
  if (method === 'GET' && route === '/api/auth') {
    const key = process.env.ANTHROPIC_API_KEY ?? '';
    const { loggedIn, authMethod } = await claudeLoginStatus();
    send(res, 200, {
      mode: authModeDefault(),
      apiKeyPresent: key.trim().length > 0, // only whether, never the key
      loggedIn,
      authMethod,
    });
    return;
  }

  // ---- the team settings ----
  if (route === '/api/team') {
    if (method === 'GET') {
      const view = teamView();
      send(res, view.code, view.body as Json); // never the settings file's path
      return;
    }
    if (method === 'PUT') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        send(res, 400, { error: 'the body must be an object of auth, lockApi, models', problems: [] });
        return;
      }
      // everything is validated before anything is written
      const { problems, config } = applyPatch(body as Record<string, unknown>);
      if (problems.length || !config) {
        send(res, 400, { error: 'the team settings are not valid (nothing was saved)', problems });
        return;
      }
      writeTeam(config);
      const view = teamView();
      send(res, view.code, view.body as Json);
      return;
    }
    if (method === 'DELETE') {
      removeTeam(); // idempotent: a missing file is the defaults
      const view = teamView();
      send(res, view.code, view.body as Json);
      return;
    }
    send(res, 405, { error: `method ${method} is not supported here`, problems: [] });
    return;
  }

  // ---- the apps (read-only: it looks, it starts nothing) ----
  if (method === 'GET' && route === '/api/apps') {
    send(res, 200, await appsView());
    return;
  }

  // ---- the workspace (phase 7A) ----
  if (method === 'GET' && route === '/api/workspace') {
    const view = statusView();
    const team = readTeam();
    send(res, 200, {
      ...view,
      locked: team.problems.length ? false : team.config?.lockApi === true,
      effectiveAuth: team.problems.length ? 'api' : effectiveAuth(team.config),
    });
    return;
  }

  // ---- is the app up? (phase 7C-2) ----
  if (method === 'GET' && route === '/api/workspace/app') {
    send(res, 200, appStatus() as unknown as Json);
    return;
  }

  // ---- the change loop (phase 7D-1) ----
  if (method === 'GET' && route === '/api/workspace/changes') {
    send(res, 200, { changes: listChanges(), applied: appliedChange() } as unknown as Json);
    return;
  }
  if (route === '/api/workspace/change') {
    if (method === 'POST' || method === 'DELETE') {
      const roleRun = await settledRoleRun();
      if (roleRun || currentRun) {
        const id = roleRun?.id ?? currentRun?.id ?? '';
        send(res, 409, { error: `a run is already going (${id}); change the app when it ends`, problems: [] });
        return;
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const scenario = typeof body?.scenario === 'string' ? body.scenario : '';
        if (!scenario) {
          send(res, 400, { error: 'the body needs "scenario"', problems: [] });
          return;
        }
        const r = applyChange(scenario);
        if (r.code !== 0) {
          send(res, 400, { error: r.message, problems: [] });
          return;
        }
        send(res, 200, statusView());
        return;
      }
      const r = revertChange();
      if (r.code !== 0) {
        send(res, 400, { error: r.message, problems: [] });
        return;
      }
      send(res, 200, statusView());
      return;
    }
    send(res, 405, { error: `method ${method} is not supported here`, problems: [] });
    return;
  }

  // ---- scoring the workspace (phase 7C-3) ----
  if (route === '/api/workspace/score') {
    if (method !== 'POST') {
      send(res, 405, { error: `method ${method} is not supported here`, problems: [] });
      return;
    }
    const roleRun = await settledRoleRun();
    if (roleRun || currentRun) {
      const id = roleRun?.id ?? currentRun?.id ?? '';
      send(res, 409, { error: `a run is already going (${id}); score when it ends`, problems: [] });
      return;
    }
    const r = scoreWorkspace();
    if (r.code !== 0) {
      send(res, 400, { error: r.message ?? 'scoring failed', problems: [] });
      return;
    }
    send(res, 200, (r.card ?? {}) as Json);
    return;
  }

  if (method === 'GET' && route === '/api/workspace/scores') {
    send(res, 200, listScores() as unknown as Json);
    return;
  }

  // ---- do the cases cover the sources? (no model; nothing leaves this machine) ----
  if (method === 'GET' && (route === '/api/workspace/coverage' || route === '/api/workspace/coverage/pack')) {
    try {
      const dir = workspacePath();
      const marker = readMarker(dir);
      if (!marker) throw new Error('no workspace yet - run Init first');
      if (route === '/api/workspace/coverage') {
        const s = snapshot(dir, marker.scenario);
        send(res, 200, { cases: s.cases.length, rows: table(s) } as unknown as Json);
      } else {
        const p = writePack(dir, marker.scenario, `${dir}.coverage`);
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="${p.name}"`, 'cache-control': 'no-store' });
        res.end(p.text);
      }
    } catch (e) {
      send(res, 400, { error: (e as Error).message, problems: [] });
    }
    return;
  }

  // ---- the round report and a workspace file's text (phase 7E) ----
  if (method === 'GET' && route === '/api/workspace/report') {
    const r = buildRoundReport();
    if (r.code !== 0) {
      send(res, 400, { error: r.message ?? 'the report could not be built', problems: [] });
      return;
    }
    send(res, 200, { markdown: r.md, report: r.json, path: r.path, jsonPath: r.jsonPath } as unknown as Json);
    return;
  }
  if (method === 'GET' && route === '/api/workspace/file') {
    const r = readWorkspaceFile(url.searchParams.get('path') ?? '');
    if (r.code !== 0) {
      send(res, r.code, { error: r.message ?? 'the file could not be read', problems: [] });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(r.text ?? '');
    return;
  }

  // ---- the test strategy (phase 7B-2) ----
  if (route === '/api/workspace/strategy') {    if (method === 'GET') {
      send(res, 200, strategyView() as Json);
      return;
    }
    if (method === 'PUT') {
      const body = await readJson(req);
      let input: { accept: true } | { doc: unknown };
      if (body?.accept === true) input = { accept: true };
      else if (Array.isArray(body?.groups)) input = { doc: body };
      else {
        send(res, 400, { error: 'the body needs "accept": true or "groups": [...]', problems: [] });
        return;
      }
      const r = strategyDecide(input);
      if (r.code !== 0) {
        send(res, 400, { error: r.message, problems: r.problems });
        return;
      }
      send(res, 200, (r.view ?? strategyView()) as Json);
      return;
    }
    send(res, 405, { error: `method ${method} is not supported here`, problems: [] });
    return;
  }

  if (method === 'POST' && route === '/api/workspace/init') {
    const body = await readJson(req);
    const scenario = typeof body?.scenario === 'string' ? body.scenario : '';
    if (!scenario) {
      send(res, 400, { error: 'the body needs "scenario"', problems: [] });
      return;
    }
    const r = initWorkspace(scenario);
    if (r.code !== 0) {
      const code = /already exists/.test(r.message) ? 409 : 400;
      send(res, code, { error: r.message, problems: [] });
      return;
    }
    send(res, 201, { path: r.path, scenario: r.scenario });
    return;
  }

  if (method === 'POST' && route === '/api/workspace/refresh') {
    const roleRun = await settledRoleRun();
    if (roleRun) {
      send(res, 409, { error: `a role run is already going (${roleRun.id}); refresh when it ends`, problems: [] });
      return;
    }
    const body = await readJson(req);
    const scenario = body && typeof body.scenario === 'string' ? body.scenario : undefined;
    const r = refreshWorkspace(scenario);
    if (r.code !== 0) {
      send(res, 400, { error: r.message, problems: r.notes ?? [] });
      return;
    }
    send(res, 200, { ok: true, scenario: r.scenario, notes: r.notes });
    return;
  }

  if (method === 'POST' && route === '/api/workspace/reset') {
    const roleRun = await settledRoleRun();
    if (roleRun) {
      send(res, 409, { error: `a role run is already going (${roleRun.id}); reset when it ends`, problems: [] });
      return;
    }
    const body = await readJson(req);
    if (body?.confirm !== true) {
      send(res, 400, { error: 'the body needs "confirm": true', problems: [] });
      return;
    }
    const r = resetWorkspace(true);
    if (r.code !== 0) {
      send(res, 400, { error: r.message, problems: [] });
      return;
    }
    send(res, 200, { ok: true, message: r.message });
    return;
  }

  const briefMatch = /^\/api\/workspace\/brief\/([a-z-]+)$/.exec(route);
  if (briefMatch) {
    const role = briefMatch[1];
    if (!WORKSPACE_BRIEFS.includes(role)) {
      send(res, 404, { error: `unknown role: ${role}` });
      return;
    }
    if (method === 'PUT') {
      const body = await readJson(req);
      if (typeof body?.text !== 'string' || body.text.length < 1 || body.text.length > 20000) {
        send(res, 400, { error: 'text must be a string of 1 to 20000 characters', problems: [] });
        return;
      }
      const r = briefSet(role, body.text as string);
      if (r.code !== 0) {
        send(res, 400, { error: r.message, problems: [] });
        return;
      }
      send(res, 200, { ok: true, message: r.message });
      return;
    }
    if (method === 'DELETE') {
      const r = briefReset(role);
      if (r.code !== 0) {
        send(res, 400, { error: r.message, problems: [] });
        return;
      }
      send(res, 200, { ok: true, message: r.message });
      return;
    }
    send(res, 405, { error: `method ${method} is not supported here`, problems: [] });
    return;
  }

  if (method === 'POST' && route === '/api/workspace/run') {
    const body = await readJson(req);
    const role = typeof body?.role === 'string' ? body.role : '';
    if (!WORKSPACE_ROLES.includes(role)) {
      send(res, 400, { error: `unknown role: ${role} (${WORKSPACE_ROLES.join(', ')})`, problems: [] });
      return;
    }
    const step = typeof body?.step === 'string' ? body.step : undefined;
    const stepDef = step === undefined ? null : (STEPS.find((s) => s.step === step) ?? null);
    if (body?.step !== undefined && (!stepDef || stepDef.role !== role)) {
      send(res, 400, {
        error: `--step ${String(body.step)} is not for ${role} (the steps are ${STEPS.map((s) => `${s.role}/${s.step}`).join(', ')})`,
        problems: [],
      });
      return;
    }
    if (!readMarker()) {
      send(res, 400, { error: 'no workspace - create one first', problems: [] });
      return;
    }
    // a step that needs the app is refused before any process starts
    if (stepDef?.needsApp) {
      const st = appStatus();
      if (!st.up) {
        send(res, 400, { error: appDownMessage(st), problems: [] });
        return;
      }
    }
    // the owner decides the strategy before the analyst may start: checked here,
    // before any process is spawned
    const gate = strategyGate(workspacePath(), role);
    if (gate) {
      send(res, 400, { error: gate, problems: [] });
      return;
    }
    const roleRun = await settledRoleRun();
    if (roleRun || currentRun) {
      const id = roleRun?.id ?? currentRun?.id ?? '';
      send(res, 409, { error: `a run is already going (${id}); one at a time`, problems: [] });
      return;
    }
    if (stepDef?.needsApp && demoStatus().running) {
      send(res, 409, { error: 'a demo run uses the app right now; stop it on the Watch page first', problems: [] });
      return;
    }
    const team = readTeam();
    if (team.problems.length) {
      send(res, 400, { error: 'the team settings cannot be read', problems: team.problems });
      return;
    }
    const locked = team.config?.lockApi === true;
    const requested = body && typeof body.auth === 'string' ? (body.auth as string) : undefined;
    const resolved = resolveRoleAuth(requested, locked);
    if (resolved.error) {
      send(res, 400, { error: resolved.error, problems: [] });
      return;
    }
    if (resolved.auth === 'api' && body?.yes !== true) {
      send(res, 400, { error: 'the real agents cost money on the API: send "yes": true (or run on the Claude login)', problems: [] });
      return;
    }
    const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
    const args = [
      'scripts/workspace.ts',
      'run-role',
      role,
      '--auth',
      resolved.auth,
      '--run-id',
      id,
      ...(step ? ['--step', step] : []),
      ...(resolved.auth === 'api' ? ['--yes'] : []),
    ];
    const env = {
      ...process.env,
      QA_WORKSPACE: workspacePath(),
      QA_AUTH: resolved.auth,
      TEAM_CONFIG: teamFile(),
      QA_SHOW_DIR: showDir(), // the tests this role runs can be watched
      ...(locked ? { QA_API_LOCK: '1' } : {}),
    };
    const child = spawn(process.execPath, args, { cwd: ROOT, env, detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
    child.unref();
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    currentRoleRun = { id, role, auth: resolved.auth, ...(step ? { step } : {}), startedAt: new Date().toISOString(), child, exited };
    child.once('exit', () => {
      if (currentRoleRun?.id === id) currentRoleRun = null;
    });
    send(res, 202, { id, role, status: 'running', auth: resolved.auth, ...(step ? { step } : {}) });
    return;
  }

  const wsStopMatch = /^\/api\/workspace\/run\/([0-9a-f-]+)\/stop$/.exec(route);
  if (method === 'POST' && wsStopMatch) {
    const id = wsStopMatch[1];
    // a run whose record already says anything but "running" is over, even if
    // the server's own exit event has not arrived yet
    const onDisk = WS_RUN_ID_RE.test(id) ? (runDetail(workspacePath(), id) as Record<string, unknown> | null) : null;
    const stillRunning = currentRoleRun?.id === id && (onDisk === null || onDisk.status === 'running');
    if (!WS_RUN_ID_RE.test(id) || !stillRunning) {
      const known = WS_RUN_ID_RE.test(id) && (onDisk !== null || currentRoleRun?.id === id);
      send(res, known ? 400 : 404, { error: known ? `run ${id} is not running` : `no such run: ${id}`, problems: [] });
      return;
    }
    // record it stopped before the process group dies, so the record never lies;
    // when the child has not written its record yet, the server's own base is used
    const run = currentRoleRun!;
    const dir = workspacePath();
    const rec = (runDetail(dir, id) as Record<string, unknown> | null) ?? {
      id,
      role: run.role,
      startedAt: run.startedAt,
      auth: run.auth,
      model: '',
      usd: null,
      turns: null,
      durationMs: null,
      ...(run.step ? { step: run.step } : {}),
    };
    writeWorkspaceRun(dir, {
      id,
      role: String(rec.role),
      status: 'stopped',
      startedAt: String(rec.startedAt),
      finishedAt: new Date().toISOString(),
      auth: String(rec.auth),
      model: String(rec.model),
      usd: (rec.usd as number | null) ?? null,
      turns: (rec.turns as number | null) ?? null,
      durationMs: (rec.durationMs as number | null) ?? null,
      exitCode: null,
      ...(rec.step ? { step: String(rec.step) } : {}),
      costRow: (rec.costRow as string | null) ?? null,
    });
    try {
      process.kill(-run.child.pid!, 'SIGTERM'); // the whole process group
    } catch {
      try { run.child.kill('SIGTERM'); } catch { /* gone */ }
    }
    // 200 means the slot is free: wait for the child to go, then force it
    if (!(await exitWithin(run.exited, 10_000))) {
      try {
        process.kill(-run.child.pid!, 'SIGKILL'); // the whole process group
      } catch {
        try { run.child.kill('SIGKILL'); } catch { /* gone */ }
      }
      await exitWithin(run.exited, 2_000);
    }
    send(res, 200, { ok: true, id, status: 'stopped' });
    return;
  }

  const wsRunMatch = /^\/api\/workspace\/run\/([0-9a-f-]+)$/.exec(route);
  if (method === 'GET' && wsRunMatch) {
    const id = wsRunMatch[1];
    let detail = WS_RUN_ID_RE.test(id) ? runDetail(workspacePath(), id) : null;
    // a just-started run may not have its record on disk for a moment: the
    // server knows it is running, so say so instead of a 404
    if (!detail && currentRoleRun?.id === id) {
      detail = {
        id,
        role: currentRoleRun.role,
        status: 'running',
        startedAt: currentRoleRun.startedAt,
        finishedAt: null,
        auth: currentRoleRun.auth,
        model: '',
        usd: null,
        turns: null,
        durationMs: null,
        exitCode: null,
        ...(currentRoleRun.step ? { step: currentRoleRun.step } : {}),
        costRow: null,
        log: null,
      };
    }
    if (!detail) {
      send(res, 404, { error: `no such run: ${id}` });
      return;
    }
    // the record already carries costRow: the raw cost.tsv row (or null)
    send(res, 200, { ...detail, costRow: (detail as Record<string, unknown>).costRow ?? null });
    return;
  }

  if (method === 'GET' && route === '/api/workspace/runs') {
    send(res, 200, readRuns(workspacePath()) as unknown as Json);
    return;
  }

  // ---- the runs ----
  if (method === 'POST' && route === '/api/run') {
    const body = await readJson(req);
    if (!body) {
      send(res, 400, { error: 'unreadable JSON body', problems: [] });
      return;
    }
    const r = await startRun(body);
    send(res, r.code, r.body);
    return;
  }

  const runStopMatch = /^\/api\/run\/([0-9a-f-]+)\/stop$/.exec(route);
  if (method === 'POST' && runStopMatch) {
    const id = runStopMatch[1];
    if (!RUN_ID_RE.test(id) || !currentRun || currentRun.id !== id) {
      send(res, RUN_ID_RE.test(id) && readRun(id) ? 400 : 404, {
        error: RUN_ID_RE.test(id) && readRun(id) ? `run ${id} is not running` : `no such run: ${id}`,
        problems: [],
      });
      return;
    }
    currentRun.killed = true;
    try {
      process.kill(-currentRun.child.pid!, 'SIGTERM'); // the whole process group
    } catch {
      try {
        currentRun.child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    }
    send(res, 200, { ok: true, id, status: 'stopped' });
    return;
  }

  const runMatch = /^\/api\/run\/([0-9a-f-]+)$/.exec(route);
  if (method === 'GET' && runMatch) {
    const r = runView(runMatch[1]);
    if (!r) send(res, 404, { error: `no such run: ${runMatch[1]}` });
    else send(res, r.code, r.body);
    return;
  }

  if (method === 'GET' && route === '/api/runs') {
    const dir = runsDir();
    const list: Json[] = [];
    if (fs.existsSync(dir)) {
      for (const id of fs.readdirSync(dir)) {
        if (!RUN_ID_RE.test(id)) continue; // never touched, never listed
        const stored = readRun(id);
        if (!stored) continue;
        const status = stored.status === 'running' && currentRun?.id !== id ? 'failed' : stored.status;
        list.push({ id, scenario: stored.scenario, team: stored.team, status, score: stored.score, verdict: stored.verdict, startedAt: stored.startedAt });
      }
    }
    list.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    send(res, 200, list as unknown as Json);
    return;
  }

  // ---- the Watch page ----
  if (method === 'GET' && route === '/api/show') {
    send(res, 200, {
      recordings: listShows(),
      demo: demoStatus(),
      specs: Object.fromEntries(SOURCES.map((s) => [s, countSpecs(s)])),
    } as unknown as Json);
    return;
  }
  const showEventsMatch = /^\/api\/show\/([0-9a-f-]+)\/events$/.exec(route);
  if (method === 'GET' && showEventsMatch) {
    const r = showEvents(showEventsMatch[1], Number(url.searchParams.get('from') ?? 0));
    if (r) send(res, 200, r as unknown as Json);
    else send(res, 404, { error: 'no such recording' });
    return;
  }
  const showFrameMatch = /^\/api\/show\/([0-9a-f-]+)\/frame\/([A-Za-z0-9-]+\.jpg)$/.exec(route);
  if (method === 'GET' && showFrameMatch) {
    const image = showFrame(showFrameMatch[1], showFrameMatch[2]);
    if (!image) {
      send(res, 404, { error: 'no such frame' });
      return;
    }
    // a frame never changes once written
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400, immutable' });
    res.end(image);
    return;
  }
  if (method === 'POST' && route === '/api/show/run') {
    const body = await readJson(req);
    const source = body?.source as Source;
    if (!SOURCES.includes(source)) {
      send(res, 400, { error: `the source must be one of: ${SOURCES.join(', ')}`, problems: [] });
      return;
    }
    if ((await settledRoleRun()) || currentRun) {
      send(res, 409, { error: 'a team run is going; wait for it or stop it first', problems: [] });
      return;
    }
    const cli = await runCli(['stack', 'status']);
    let stack: { running?: boolean; ports?: Record<string, number> } = {};
    try {
      stack = JSON.parse(cli.output.slice(cli.output.indexOf('{'))) as typeof stack;
    } catch {
      /* no stack record: not running */
    }
    if (!stack.running) {
      send(res, 409, { error: 'the app is not running; start the stack first', problems: [] });
      return;
    }
    const r = startDemo(source, stack.ports ?? {}, body?.slow === true);
    send(res, r.code, r.body as Json);
    return;
  }
  if (method === 'POST' && route === '/api/show/stop') {
    if (stopDemo()) send(res, 200, { ok: true });
    else send(res, 400, { error: 'no demo run is going', problems: [] });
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

// The static route: only the UI's own files, nothing else (no traversal).
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/watch.html': { file: 'watch.html', type: 'text/html; charset=utf-8' },
  '/watch.js': { file: 'watch.js', type: 'text/javascript; charset=utf-8' },
  '/watch.css': { file: 'watch.css', type: 'text/css; charset=utf-8' },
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
  // a malformed request line (a hostile "name" with a space in it, say) never
  // reaches the router: it is still "not found", never a crash, never 400
  srv.on('clientError', (_err, socket) => socket.end('HTTP/1.1 404 not found\r\ncontent-type: application/json\r\n\r\n{"error":"no such route"}'));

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
