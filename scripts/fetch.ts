// Fetch step: the ONLY code that reads the tracker and chat. Agents never touch those systems.
// The source is the mock tools: tracker/chat YAML, the simulated clock and the
// scenario overlays, which is what the v2 orchestrator calls.
// Keeps what changed in the window, redacts secrets, maps tickets to flows and case
// documents, flags instruction-like text, writes one JSON file.
//   node scripts/fetch.ts [--source yaml] [--since ISO] [--until ISO] [--out file]
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadFlows, arg } from '../runner/src/lib.ts';
import { redact, looksLikeInstruction } from './redact.ts';
import { readState, now as simNow, loadYaml } from '../control/lib.ts';
import { loadTracker, mergeOverlay, viewAt } from '../control/tracker.ts';
import { loadScenario } from '../control/scenario.ts';
import { loadChatChannels, mergeChatOverlay, flattenChannel } from '../control/chat.ts';

const args = process.argv.slice(2);
const source = arg(args, 'source') ?? 'yaml';
if (source !== 'yaml') {
  console.error(`unknown source "${source}": the bench serves the mock tools (--source yaml)`);
  process.exit(2);
}
const state = readState();
const until = arg(args, 'until') ?? simNow().toISOString();
const since = arg(args, 'since') ?? new Date(Date.parse(until) - 86_400_000).toISOString();
const out = arg(args, 'out') ?? path.join(ROOT, `results/watch/${until.slice(0, 10)}-data.json`);

const totalHits: Record<string, number> = {};
const clean = <T>(v: T): T => {
  const r = redact(JSON.stringify(v));
  for (const [k, n] of Object.entries(r.hits)) totalHits[k] = (totalHits[k] ?? 0) + n;
  return JSON.parse(r.text) as T;
};

// ticket -> flows (by header); the bench ships no automated YAML flows by
// default, so the map is empty until one is added under e2e/flows
function buildCasesByTicket(keys: string[]): Record<string, { flows: string[]; docs: string[] }> {
  const casesByTicket: Record<string, { flows: string[]; docs: string[] }> = {};
  const flows = loadFlows();
  for (const key of keys) {
    const f = flows.filter((x) => x.tickets.includes(key)).map((x) => `${x.caseId} (${x.file})`);
    if (f.length) casesByTicket[key] = { flows: f, docs: [] };
  }
  return casesByTicket;
}

// ---- load the two sources into a common shape ----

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
const allKeys: string[] = eff.tickets.map((t) => t.key);
const totalTickets = eff.tickets.length;
const tickets = eff.tickets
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
const chat = channels
  .map(flattenChannel)
  .map((c) => ({ channel: c.channel, messages: c.messages.filter((m) => inWin(m.at)).map((m) => ({ ts: m.at, author: m.author, text: m.text })) }));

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
