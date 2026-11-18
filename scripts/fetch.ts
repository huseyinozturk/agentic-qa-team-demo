// Fetch step: the ONLY code that reads the tracker and chat. Agents never touch those systems.
// Two sources:
//   default          the old JSON fixtures (demo.sh depends on this; unchanged behaviour)
//   --source yaml    the mock tools: tracker/chat YAML, the simulated clock, scenario overlays
// Keeps what changed in the window, redacts secrets, maps tickets to flows and case
// documents, flags instruction-like text, writes one JSON file.
//   node scripts/fetch.ts [--source yaml] [--since ISO] [--until ISO] [--out file]
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadFlows, arg, walk } from '../runner/src/lib.ts';
import { redact, looksLikeInstruction } from './redact.ts';
import { readState, now as simNow, loadYaml } from '../control/lib.ts';
import { loadTracker, mergeOverlay, viewAt } from '../control/tracker.ts';
import { loadScenario } from '../control/scenario.ts';
import { loadChatChannels, mergeChatOverlay, flattenChannel } from '../control/chat.ts';

const args = process.argv.slice(2);
const yaml = arg(args, 'source') === 'yaml';
const state = readState();
const until =
  arg(args, 'until') ?? (yaml ? simNow().toISOString() : '2025-03-14T08:00:00Z');
const since =
  arg(args, 'since') ?? (yaml ? new Date(Date.parse(until) - 86_400_000).toISOString() : '2025-03-13T08:00:00Z');
const out = arg(args, 'out') ?? path.join(ROOT, `docs/qa-team/watch/${until.slice(0, 10)}-data.json`);

const totalHits: Record<string, number> = {};
const clean = <T>(v: T): T => {
  const r = redact(JSON.stringify(v));
  for (const [k, n] of Object.entries(r.hits)) totalHits[k] = (totalHits[k] ?? 0) + n;
  return JSON.parse(r.text) as T;
};

// ticket -> flows (by header) and case documents (by grep)
function buildCasesByTicket(keys: string[]): Record<string, { flows: string[]; docs: string[] }> {
  const casesByTicket: Record<string, { flows: string[]; docs: string[] }> = {};
  const caseFiles = walk(path.join(ROOT, 'docs/cases'))
    .filter((p) => p.endsWith('.md'))
    .map((p) => ({ rel: path.relative(ROOT, p), lines: fs.readFileSync(p, 'utf8').split('\n') }));
  const flows = loadFlows();
  for (const key of keys) {
    const f = flows.filter((x) => x.tickets.includes(key)).map((x) => `${x.caseId} (${x.file})`);
    const d = caseFiles
      .flatMap((cf) => cf.lines.map((l, i) => (l.includes(key) && /^type:/.test(l) ? `${cf.rel}:${i + 1}` : '')).filter(Boolean));
    if (f.length || d.length) casesByTicket[key] = { flows: f, docs: d };
  }
  return casesByTicket;
}

// ---- load the two sources into a common shape ----

let tickets: any[];
let chat: { channel: string; messages: { ts: string; author: string; text: string }[] }[];
let allKeys: string[];
let totalTickets: number;

if (yaml) {
  const untilMs = Date.parse(until);
  const sinceMs = Date.parse(since);
  const inWin = (iso: string) => Date.parse(iso) >= sinceMs && Date.parse(iso) < untilMs;
  let tracker = loadTracker();
  let channels = loadChatChannels();
  if (state.scenario) {
    const { file, sc } = loadScenario(state.scenario);
    if (sc.tracker) tracker = mergeOverlay(tracker, loadYaml(path.join(path.dirname(file), sc.tracker)));
    if (sc.chat) channels = mergeChatOverlay(channels, loadYaml(path.join(path.dirname(file), sc.chat)));
  }
  const eff = viewAt(tracker, untilMs); // the tracker as it looked at 'until'
  allKeys = eff.tickets.map((t) => t.key);
  totalTickets = eff.tickets.length;
  tickets = eff.tickets
    .filter((t) => inWin(t.created_at) || (t.history ?? []).some((h) => inWin(h.at)) || (t.comments ?? []).some((c) => inWin(c.at)))
    .map((t) => ({
      key: t.key,
      type: t.type,
      summary: t.summary,
      status: t.status, // the status at 'until'
      priority: t.priority,
      labels: t.labels ?? [],
      sprint: t.sprint,
      description: t.description ?? '',
      acceptanceCriteria: t.acceptance_criteria ?? [],
      changes: (t.history ?? []).filter((h) => inWin(h.at)).map((h) => ({ at: h.at, field: h.field, from: h.from, to: h.to })),
      comments: (t.comments ?? []).filter((c) => inWin(c.at)).map((c) => ({ id: c.id, author: c.author, at: c.at, body: c.body })),
    }));
  chat = channels
    .map(flattenChannel)
    .map((c) => ({ channel: c.channel, messages: c.messages.filter((m) => inWin(m.at)).map((m) => ({ ts: m.at, author: m.author, text: m.text })) }));
} else {
  // the old JSON fixtures, exactly as before
  const tracker = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/tracker.json'), 'utf8'));
  const chatJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/chat.json'), 'utf8'));
  const inWindow = (iso: string) => iso >= since && iso < until;
  tickets = tracker.tickets.filter((t: any) => inWindow(t.updatedAt));
  chat = chatJson.channels.map((c: any) => ({ channel: c.name, messages: c.messages.filter((m: any) => inWindow(m.ts)) }));
  allKeys = tracker.tickets.map((t: any) => t.key);
  totalTickets = tracker.tickets.length;
}

// ---- shared: case mapping, injection hints, redaction, output ----

const casesByTicket = buildCasesByTicket(allKeys);

const injectionSuspects: { source: string; text: string }[] = [];
for (const t of tickets)
  for (const c of t.comments ?? []) if (looksLikeInstruction(c.body)) injectionSuspects.push({ source: `${t.key} comment ${c.id} by ${c.author}`, text: c.body });
for (const c of chat)
  for (const m of c.messages) if (looksLikeInstruction(m.text)) injectionSuspects.push({ source: `${c.channel} message at ${m.ts} by ${m.author}`, text: m.text });

const data = clean({ window: { since, until }, tickets, chat, casesByTicket, injectionSuspects });
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ ...data, redaction: { hits: totalHits } }, null, 2) + '\n');

const raw = fs.readFileSync(out, 'utf8');
console.log(`fetched ${tickets.length} of ${totalTickets} tickets, ${chat.reduce((n, c) => n + c.messages.length, 0)} chat messages (window ${since} .. ${until})`);
console.log(`redacted: ${Object.entries(totalHits).map(([k, n]) => `${k} x${n}`).join(', ') || 'nothing'}`);
console.log(`instruction-like texts flagged: ${injectionSuspects.length} (to be quoted as data, never acted on)`);
console.log(`secret still present in output: ${/eyJhbGci|FAKE-0123/.test(raw) ? 'YES (bug!)' : 'no'}`);
console.log(`written: ${path.relative(ROOT, out)}`);
