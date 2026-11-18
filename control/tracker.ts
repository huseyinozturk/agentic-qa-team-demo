// The tracker (Jira-like, one YAML file): loading, validation, scenario overlays
// and the "effective view" at a point in time.
import path from 'node:path';
import { loadYaml, toolsDir, isDate } from './lib.ts';

export const TICKET_TYPES = ['story', 'bug', 'task', 'chore'];

export type Comment = { id: string; author: string; at: string; body: string };
export type HistoryEvent = { at: string; field: string; from?: string; to?: string };
export type Ticket = {
  key: string;
  type: string;
  summary: string;
  created_at: string;
  initial_status: string;
  status: string;
  priority?: string;
  labels?: string[];
  assignee?: string;
  sprint?: string;
  parent?: string;
  description?: string;
  acceptance_criteria?: string[];
  comments?: Comment[];
  history?: HistoryEvent[];
  updated_at?: string;
};
export type Sprint = { id: string; name: string; start: string; end: string; active?: boolean };
export type Tracker = { project?: string; statuses: string[]; sprints?: Sprint[]; tickets: Ticket[] };

export const trackerFile = () => path.join(toolsDir(), 'tracker', 'project.yaml');
export const loadTracker = (file = trackerFile()): Tracker => loadYaml<Tracker>(file);

// Every problem, one per line, naming the offending value.
export function validateTracker(t: Tracker): string[] {
  const problems: string[] = [];
  const statuses = Array.isArray(t.statuses) ? t.statuses : [];
  if (statuses.length === 0) problems.push('statuses must be a non-empty list');
  const sprintIds = new Set((t.sprints ?? []).map((s) => s.id));
  const keys = new Set<string>();
  for (const tk of t.tickets ?? []) {
    const label = tk?.key ?? '(no key)';
    if (!tk?.key || !/^TM-\d+$/.test(tk.key)) problems.push(`invalid key: ${tk?.key}`);
    else {
      if (keys.has(tk.key)) problems.push(`duplicate key: ${tk.key}`);
      keys.add(tk.key);
    }
    if (!statuses.includes(tk.status)) problems.push(`invalid status: ${tk.status}`);
    if (!statuses.includes(tk.initial_status)) problems.push(`invalid status: ${tk.initial_status}`);
    if (!TICKET_TYPES.includes(tk.type)) problems.push(`invalid type: ${tk.type} (ticket ${label})`);
    if (tk.sprint && !sprintIds.has(tk.sprint)) problems.push(`unknown sprint: ${tk.sprint} (ticket ${label})`);
    if (!isDate(tk.created_at)) problems.push(`invalid created_at: ${tk.created_at} (ticket ${label})`);
    const created = isDate(tk.created_at) ? Date.parse(tk.created_at) : NaN;
    let prev = created;
    for (const h of tk.history ?? []) {
      if (!isDate(h.at)) {
        problems.push(`invalid history at: ${h?.at} (ticket ${label})`);
        continue;
      }
      const at = Date.parse(h.at);
      if (at < created) problems.push(`history earlier than created_at for ${label}: ${h.at}`);
      if (at < prev) problems.push(`history out of order for ${label}: ${h.at}`);
      prev = at;
    }
    // consistency: replaying the status history from initial_status must end at status
    let replayed = tk.initial_status;
    for (const h of tk.history ?? []) if (h.field === 'status') replayed = h.to ?? replayed;
    if (statuses.length > 0 && tk.status !== undefined && replayed !== tk.status)
      problems.push(`status mismatch for ${label}`);
  }
  return problems;
}

// Merge a scenario overlay over the base tracker:
// - known key: every overlay field replaces the base one (except key);
//   comments and history are appended, then each list is sorted by `at`.
// - unknown key: the ticket is added as it is.
export function mergeOverlay(base: Tracker, overlay: { tickets?: Ticket[] } | null | undefined): Tracker {
  const tickets: Ticket[] = (base.tickets ?? []).map((t) => ({
    ...t,
    comments: [...(t.comments ?? [])],
    history: [...(t.history ?? [])],
  }));
  for (const ot of overlay?.tickets ?? []) {
    const i = tickets.findIndex((t) => t.key === ot.key);
    if (i === -1) {
      tickets.push({ ...ot });
      continue;
    }
    const t: Ticket = { ...tickets[i] };
    for (const [k, v] of Object.entries(ot)) {
      if (k === 'key' || k === 'comments' || k === 'history') continue;
      if (v !== undefined && v !== null) (t as Record<string, unknown>)[k] = v;
    }
    if (Array.isArray(ot.comments)) t.comments = [...t.comments, ...ot.comments];
    if (Array.isArray(ot.history)) t.history = [...t.history, ...ot.history];
    t.comments = [...t.comments].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    t.history = [...t.history].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    tickets[i] = t;
  }
  return { ...base, tickets };
}

// The tracker as it looked at time atMs: only tickets that already exist,
// statuses replayed through history, future comments and history events hidden.
export function viewAt(t: Tracker, atMs: number): Tracker {
  const tickets = (t.tickets ?? [])
    .filter((tk) => isDate(tk.created_at) && Date.parse(tk.created_at) <= atMs)
    .map((tk) => {
      const history = (tk.history ?? []).filter((h) => isDate(h.at) && Date.parse(h.at) <= atMs);
      const comments = (tk.comments ?? []).filter((c) => isDate(c.at) && Date.parse(c.at) <= atMs);
      let status = tk.initial_status;
      for (const h of history) if (h.field === 'status') status = h.to ?? status;
      return {
        ...tk,
        status,
        history,
        comments,
        sprint: tk.sprint ?? null,
        labels: tk.labels ?? [],
        priority: tk.priority ?? null,
        description: tk.description ?? '',
        acceptance_criteria: tk.acceptance_criteria ?? [],
      };
    });
  return { ...t, tickets };
}
