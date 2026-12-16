// Decision Inbox (`<controlDir>/decisions.json`).
// Uniform approval envelope: today a human owner decides every pending item;
// later a policy or autonomous decision agent can plug into the exact same API.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  validateDecisionInbox,
  type DecisionInbox,
  type DecisionItem,
  type DecisionKind,
  type DecisionStatus,
  type StrategyOutput,
} from './schemas.ts';

const inboxPath = (controlDir: string) => path.join(controlDir, 'decisions.json');

function canonicalPayload(value: unknown): unknown {
  if (typeof value === 'number' && Object.is(value, -0)) return 0;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalPayload);
  const record = value as Record<string, unknown>;
  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) sorted[key] = canonicalPayload(record[key]);
  return sorted;
}

function payloadDigest(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload(value)) ?? 'null').digest('hex');
}

export function loadInbox(controlDir: string): DecisionInbox {
  const p = inboxPath(controlDir);
  if (!fs.existsSync(p)) {
    const empty: DecisionInbox = { version: 2, items: [] };
    saveInbox(controlDir, empty);
    return empty;
  }
  return JSON.parse(fs.readFileSync(p, 'utf8')) as DecisionInbox;
}

export function saveInbox(controlDir: string, inbox: DecisionInbox): void {
  const check = validateDecisionInbox(inbox);
  if (!check.ok) throw new Error(`invalid decision inbox: ${check.errors.join('; ')}`);
  fs.mkdirSync(controlDir, { recursive: true });
  const tmp = `${inboxPath(controlDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(inbox, null, 2) + '\n');
  fs.renameSync(tmp, inboxPath(controlDir));
}

export function upsertDecision(
  controlDir: string,
  item: { id: string; stage: 'strategy' | 'findings'; kind: DecisionKind; title: string; payload: unknown; reopen?: boolean },
): DecisionItem {
  const inbox = loadInbox(controlDir);
  const existing = inbox.items.find((x) => x.id === item.id);
  const incomingHash = payloadDigest(item.payload);
  if (existing) {
    existing.title = item.title;
    existing.kind = item.kind;
    // Preserve an owner-edited payload when the orchestrator re-upserts the
    // exact same model proposal on resume (or reuses a strategy checkpoint
    // without an explicit reopen).
    const sameEditedProposal =
      existing.status === 'edited' &&
      !item.reopen &&
      (existing.kind === 'strategy' ||
        (existing.proposed_payload_hash !== undefined && existing.proposed_payload_hash === incomingHash));
    if (sameEditedProposal) {
      if (existing.proposed_payload_hash === undefined) existing.proposed_payload_hash = incomingHash;
      saveInbox(controlDir, inbox);
      return existing;
    }
    const changed = JSON.stringify(existing.payload) !== JSON.stringify(item.payload);
    existing.payload = item.payload;
    existing.proposed_payload_hash = incomingHash;
    // Strategy approval is a checkpoint for the same approved plan. Older
    // callers may serialize equivalent strategy values with different key
    // ordering; only an explicit reopen can invalidate that owner decision.
    // A superseded item raised again is a question for the owner again, even
    // with the same payload.
    if ((changed && existing.kind !== 'strategy') || item.reopen || existing.status === 'superseded') {
      existing.status = 'pending';
      existing.decided_by = null;
      existing.decided_at = null;
      existing.rationale = null;
    }
    saveInbox(controlDir, inbox);
    return existing;
  }
  const created: DecisionItem = {
    id: item.id,
    stage: item.stage,
    kind: item.kind,
    title: item.title,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    rationale: null,
    payload: item.payload,
    proposed_payload_hash: incomingHash,
  };
  inbox.items.push(created);
  saveInbox(controlDir, inbox);
  return created;
}

/**
 * Supersede every pending findings item that the current execution did not
 * raise (`activeIds`): it described an earlier execution. Decided items keep
 * their decision; an item raised again later returns to pending.
 */
export function supersedeStaleFindings(controlDir: string, activeIds: Set<string>, executionId: string): string[] {
  const inbox = loadInbox(controlDir);
  const superseded: string[] = [];
  const now = new Date().toISOString();
  for (const item of inbox.items) {
    if (item.stage !== 'findings' || item.status !== 'pending' || activeIds.has(item.id)) continue;
    item.status = 'superseded';
    item.decided_by = 'orchestrator';
    item.decided_at = now;
    item.rationale = `not raised again by execution ${executionId}`;
    superseded.push(item.id);
  }
  if (superseded.length) saveInbox(controlDir, inbox);
  return superseded;
}

export function decideItem(
  controlDir: string,
  id: string,
  status: Exclude<DecisionStatus, 'pending'>,
  decidedBy: string,
  rationale?: string,
  editedPayload?: unknown,
  opts: { orchestratorPayload?: unknown } = {},
): DecisionItem {
  const inbox = loadInbox(controlDir);
  const target = inbox.items.find((x) => x.id === id);
  if (!target) throw new Error(`decision item not found: ${id}`);
  target.status = status;
  target.decided_by = decidedBy;
  target.decided_at = new Date().toISOString();
  target.rationale = rationale ?? null;
  if (status === 'edited' && editedPayload !== undefined) {
    // Remember the model proposal that the owner edited so a later resume does
    // not overwrite the edit or reset the item back to pending.
    if (target.proposed_payload_hash === undefined) {
      target.proposed_payload_hash = payloadDigest(target.payload);
    }
    target.payload = editedPayload;
  }
  // The orchestrator records what the decision did to the payload (a repair
  // proposal becomes "approved" or "rejected-by-owner"); the owner cannot.
  if (opts.orchestratorPayload !== undefined) target.payload = opts.orchestratorPayload;
  saveInbox(controlDir, inbox);
  return target;
}

export function getApprovedStrategy(controlDir: string): StrategyOutput | null {
  const inbox = loadInbox(controlDir);
  const strat = inbox.items.find((x) => x.stage === 'strategy' && x.kind === 'strategy');
  if (!strat) return null;
  if (strat.status === 'approved' || strat.status === 'edited') {
    return strat.payload as StrategyOutput;
  }
  return null;
}

export function renderInboxMarkdown(inbox: DecisionInbox): string {
  const lines = ['# Decision Inbox', ''];
  if (inbox.items.length === 0) {
    lines.push('_No items in inbox._');
    return lines.join('\n') + '\n';
  }
  lines.push('| ID | Stage | Kind | Status | Decided By | Title |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const it of inbox.items) {
    lines.push(
      `| ${it.id} | ${it.stage} | ${it.kind} | ${it.status} | ${it.decided_by ?? '-'} | ${it.title.replaceAll('|', '\\|')} |`,
    );
  }
  return lines.join('\n') + '\n';
}
