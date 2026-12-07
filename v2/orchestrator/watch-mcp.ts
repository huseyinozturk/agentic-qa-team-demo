import fs from 'node:fs';
import path from 'node:path';
import { ExecutionBroker } from '../broker/server.ts';
import { buildCasesByTicket, buildInjectionSuspects, redactWatchPacket } from '../broker/connectors.ts';

type WatchMcpOptions = {
  scenarioName: string | null;
  clockIso: string;
  workspaceDir: string;
  sinceIso?: string;
  untilIso?: string;
  broker?: ExecutionBroker;
  auditLog?: string;
};

type RpcResponse = {
  result?: { structuredContent?: unknown; isError?: boolean; content?: Array<{ text?: string }> };
  error?: { message?: string };
};

async function callTool(base: string, token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const response = await fetch(base, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: `${name}-${Date.now()}-${Math.random()}`, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.json() as RpcResponse;
  if (!response.ok) throw new Error(body.error?.message ?? `MCP ${name} failed with HTTP ${response.status}`);
  if (body.error) throw new Error(body.error.message ?? `MCP ${name} failed`);
  if (body.result?.isError) throw new Error(body.result.content?.[0]?.text ?? `MCP ${name} returned an error`);
  return body.result?.structuredContent;
}

function inWindow(iso: string, sinceMs: number, untilMs: number): boolean {
  const at = Date.parse(iso);
  return Number.isFinite(at) && at >= sinceMs && at < untilMs;
}

export async function buildWatchPacketViaMcp(opts: WatchMcpOptions): Promise<Record<string, unknown>> {
  const clockMs = Date.parse(opts.clockIso);
  if (!Number.isFinite(clockMs)) throw new Error('invalid bench clock');
  const requestedUntil = opts.untilIso ?? opts.clockIso;
  const requestedUntilMs = Date.parse(requestedUntil);
  if (!Number.isFinite(requestedUntilMs)) throw new Error('invalid watch until');
  const untilMs = Math.min(requestedUntilMs, clockMs);
  const untilIso = new Date(untilMs).toISOString();
  const sinceIso = opts.sinceIso ?? new Date(untilMs - 86_400_000).toISOString();
  const sinceMs = Date.parse(sinceIso);
  if (!Number.isFinite(sinceMs)) throw new Error('invalid watch since');

  const ownBroker = !opts.broker;
  const broker = opts.broker ?? new ExecutionBroker({ auditLog: opts.auditLog });
  let token: string | undefined;
  try {
    const address = await broker.listen();
    token = broker.registerJobToken({
      jobId: `watch-mcp-${Date.now()}`,
      role: 'orchestrator',
      allowedTools: ['tracker_search', 'tracker_get_issue', 'chat_history'],
      scenario: opts.scenarioName ?? undefined,
      clock: opts.clockIso,
      workspaceDir: opts.workspaceDir,
      controlDir: opts.auditLog ? path.dirname(opts.auditLog) : undefined,
    });
    const base = ['http:', '', `${address.host}:${address.port}`].join('/');

    const all = await callTool(base, token, 'tracker_search', {});
    const changed = await callTool(base, token, 'tracker_search', {
      updated_since: sinceIso,
      updated_until: untilIso,
    });
    // A cut list would make the packet differ from the file fetch without saying so.
    for (const result of [all, changed]) {
      if ((result.issues as unknown[]).length < (result.total as number)) {
        throw new Error(`tracker_search returned ${(result.issues as unknown[]).length} of ${result.total} issues; the watch packet would be incomplete`);
      }
    }
    const details = [];
    for (const issue of changed.issues as Array<{ key: string }>) {
      details.push(await callTool(base, token, 'tracker_get_issue', { key: issue.key }));
    }
    const chatResult = await callTool(base, token, 'chat_history', { since: sinceIso, until: untilIso });
    if (chatResult.has_more) throw new Error('chat_history hit its limit; the watch packet would be incomplete');

    const tickets = details.map((ticket: any) => ({
      key: ticket.key,
      type: ticket.type,
      summary: ticket.summary,
      status: ticket.status,
      priority: ticket.priority,
      labels: ticket.labels ?? [],
      sprint: ticket.sprint,
      description: ticket.description ?? '',
      acceptanceCriteria: ticket.acceptance_criteria ?? [],
      changes: (ticket.history ?? [])
        .filter((h: { at: string }) => inWindow(h.at, sinceMs, untilMs))
        .map((h: { at: string; field: string; from?: string; to?: string }) => ({
          at: h.at, field: h.field, from: h.from, to: h.to,
        })),
      comments: (ticket.comments ?? [])
        .filter((c: { at: string }) => inWindow(c.at, sinceMs, untilMs))
        .map((c: { id: string; author: string; at: string; body: string }) => ({
          id: c.id, author: c.author, at: c.at, body: c.body,
        })),
    }));
    const chat = (chatResult.channels as Array<{ channel: string; messages: Array<{ ts: string; author: string; text: string }> }>)
      .map((channel) => ({
        channel: channel.channel,
        messages: channel.messages.map((m) => ({ ts: m.ts, author: m.author, text: m.text })),
      }));
    const allKeys = (all.issues as Array<{ key: string }>).map((issue) => issue.key);
    const casesByTicket = buildCasesByTicket(allKeys);
    const injectionSuspects = buildInjectionSuspects(tickets, chat);
    return redactWatchPacket({
      window: { since: sinceIso, until: untilIso },
      tickets,
      chat,
      casesByTicket,
      injectionSuspects,
    });
  } finally {
    if (token) broker.revokeJobToken(token);
    if (ownBroker) await broker.close();
  }
}

export function writeWatchPacket(file: string, packet: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(packet, null, 2) + '\n');
}
