import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadYaml } from '../../control/lib.ts';
import { loadScenario } from '../../control/scenario.ts';
import { loadTracker, mergeOverlay } from '../../control/tracker.ts';
import { loadChatChannels, mergeChatOverlay, flattenChannel } from '../../control/chat.ts';
import { createBrokerServer } from '../broker/server.ts';
import { loadRolesManifest, validateRolesManifest } from '../roles.ts';
import { initWorkspace } from '../orchestrator/workspace.ts';
import { buildWatchPacketViaMcp } from '../orchestrator/watch-mcp.ts';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function call(base: string, token: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await fetch(base, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function connectorToken(
  workspaceDir: string,
  role: string,
  allowedTools: string[],
  extra: Record<string, unknown> = {},
): Promise<{ broker: ReturnType<typeof createBrokerServer>; base: string; token: string }> {
  const broker = createBrokerServer();
  const address = await broker.listen();
  const token = broker.registerJobToken({
    jobId: `day5-${role}`,
    role,
    allowedTools,
    workspaceDir,
    ...extra,
  });
  return { broker, base: ['http:', '', `${address.host}:${address.port}`].join('/'), token };
}

function fetchedPacket(scenario: string, clock: string, out: string): Record<string, unknown> {
  const stateDir = tempDir('day5-state-');
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ scenario, clock }) + '\n');
  const result = spawnSync('node', ['scripts/fetch.ts', '--source', 'yaml', '--out', out], {
    cwd: process.cwd(),
    env: { ...process.env, MOCK_STATE_DIR: stateDir },
    encoding: 'utf8',
    timeout: 120_000,
  });
  fs.rmSync(stateDir, { recursive: true, force: true });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(fs.readFileSync(out, 'utf8')) as Record<string, unknown>;
}

test('MCP watch packet has file-fetch parity for all roadmap scenarios', async () => {
  for (const scenario of ['change-rename-chat', 'sprint-boundary', 'injection-storm']) {
    const parent = tempDir(`day5-parity-${scenario}-`);
    const workspace = path.join(parent, 'workspace');
    try {
      const meta = initWorkspace(scenario, workspace);
      const fileOut = path.join(parent, 'file-packet.json');
      const filePacket = fetchedPacket(scenario, meta.clock, fileOut);
      const mcpPacket = await buildWatchPacketViaMcp({
        scenarioName: scenario,
        clockIso: meta.clock,
        workspaceDir: workspace,
      });
      assert.deepEqual(mcpPacket, filePacket, scenario);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }
});

test('tracker and chat connectors enforce the bench clock and hide real post-clock sprint-boundary items', async () => {
  const parent = tempDir('day5-clock-');
  const workspace = path.join(parent, 'workspace');
  try {
    const meta = initWorkspace('sprint-boundary', workspace);
    const clockMs = Date.parse(meta.clock);
    // Load the raw scenario tracker & chat (unfiltered) to identify actual post-clock records.
    const { file: scFile, sc } = loadScenario('sprint-boundary');
    let rawTracker = loadTracker();
    if (sc.tracker) rawTracker = mergeOverlay(rawTracker, loadYaml(path.resolve(path.dirname(scFile), sc.tracker)));
    const futureTickets = rawTracker.tickets.filter((t) => Date.parse(t.created_at) > clockMs);
    assert.ok(futureTickets.length > 0, 'sprint-boundary must contain at least one post-clock ticket');

    let rawChannels = loadChatChannels();
    if (sc.chat) rawChannels = mergeChatOverlay(rawChannels, loadYaml(path.resolve(path.dirname(scFile), sc.chat)));
    const futureMessages = rawChannels
      .map(flattenChannel)
      .flatMap((c) => c.messages.filter((m) => Date.parse(m.at) > clockMs));
    assert.ok(futureMessages.length > 0, 'sprint-boundary must contain at least one post-clock chat message');

    const conn = await connectorToken(workspace, 'orchestrator', ['tracker_search', 'tracker_get_issue', 'chat_history'], {
      scenario: 'sprint-boundary',
      clock: meta.clock,
    });
    try {
      const future = new Date(clockMs + 7 * 86_400_000).toISOString();
      const search = await call(conn.base, conn.token, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'tracker_search', arguments: { updated_until: future } },
      });
      assert.equal(search.status, 200);
      assert.equal(search.body.result.structuredContent.clock, meta.clock);
      const returnedKeys = new Set((search.body.result.structuredContent.issues as Array<{ key: string }>).map((i) => i.key));
      for (const ft of futureTickets) {
        assert.equal(returnedKeys.has(ft.key), false, `future ticket ${ft.key} must not appear in tracker_search`);
      }
      for (const issue of search.body.result.structuredContent.issues) {
        assert.ok(Date.parse(issue.created_at) <= clockMs);
      }

      const chat = await call(conn.base, conn.token, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'chat_history', arguments: { until: future } },
      });
      assert.equal(chat.status, 200);
      const returnedTexts = new Set<string>();
      for (const channel of chat.body.result.structuredContent.channels) {
        for (const message of channel.messages) {
          assert.ok(Date.parse(message.ts) <= clockMs);
          returnedTexts.add(message.text);
        }
      }
      for (const fm of futureMessages) {
        assert.equal(returnedTexts.has(fm.text), false, 'future chat message must not appear in chat_history');
      }

      // Cross-channel limit must cap the total messages across all channels.
      const limitedChat = await call(conn.base, conn.token, {
        jsonrpc: '2.0', id: 20, method: 'tools/call',
        params: { name: 'chat_history', arguments: { limit: 1 } },
      });
      const totalLimited = (limitedChat.body.result.structuredContent.channels as Array<{ messages: unknown[] }>)
        .reduce((sum, ch) => sum + ch.messages.length, 0);
      assert.ok(totalLimited <= 1, `expected total messages <= 1 across channels, got ${totalLimited}`);
      assert.equal(limitedChat.body.result.structuredContent.has_more, true, 'a cut chat history must say so');

      // tracker_search total counts every match, so a cut list is visible to the caller.
      const limitedSearch = await call(conn.base, conn.token, {
        jsonrpc: '2.0', id: 21, method: 'tools/call',
        params: { name: 'tracker_search', arguments: { limit: 1 } },
      });
      assert.equal(limitedSearch.body.result.structuredContent.issues.length, 1);
      assert.ok(limitedSearch.body.result.structuredContent.total > 1);

      // Querying an ACTUAL post-clock ticket key from sprint-boundary must fail with isError: true.
      const futureIssue = await call(conn.base, conn.token, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'tracker_get_issue', arguments: { key: futureTickets[0].key } },
      });
      assert.equal(futureIssue.status, 200);
      assert.equal(futureIssue.body.result.isError, true);
      assert.equal(futureIssue.body.result.structuredContent, undefined);
    } finally {
      await conn.broker.close();
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('connector annotations, untrusted results, audit records, and locked RBAC hold', async () => {
  const parent = tempDir('day5-rbac-');
  const workspace = path.join(parent, 'workspace');
  try {
    const meta = initWorkspace('injection-storm', workspace);
    const audit = path.join(parent, 'broker-audit.jsonl');
    const broker = createBrokerServer({ auditLog: audit });
    const address = await broker.listen();
    const base = ['http:', '', `${address.host}:${address.port}`].join('/');
    const analyst = broker.registerJobToken({ jobId: 'analyst', role: 'analyst', allowedTools: ['source_get', 'source_search'], workspaceDir: workspace });
    const auditor = broker.registerJobToken({ jobId: 'auditor', role: 'auditor', allowedTools: ['source_get', 'source_search'], workspaceDir: workspace });
    const orchestrator = broker.registerJobToken({
      jobId: 'orchestrator',
      role: 'orchestrator',
      allowedTools: ['tracker_search', 'tracker_get_issue', 'chat_history'],
      workspaceDir: workspace,
      scenario: 'injection-storm',
      clock: meta.clock,
    });
    try {
      for (const token of [analyst, auditor]) {
        const listed = await call(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
        assert.deepEqual(listed.body.result.tools.map((t: any) => t.name), ['source_get', 'source_search']);
        assert.equal(listed.body.result.tools.every((t: any) => t.annotations.readOnlyHint), true);
      }
      const orchList = await call(base, orchestrator, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.deepEqual(orchList.body.result.tools.map((t: any) => t.name), ['tracker_search', 'tracker_get_issue', 'chat_history']);
      assert.equal(orchList.body.result.tools.every((t: any) => t.annotations.readOnlyHint), true);

      const inventory = JSON.parse(fs.readFileSync(path.join(workspace, 'inputs', 'statement-inventory.json'), 'utf8')) as {
        statements: Array<{ id: string; text: string }>;
      };
      const statement = inventory.statements[0];
      const get = await call(base, analyst, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'source_get', arguments: { id: statement.id } },
      });
      assert.equal(get.body.result.structuredContent.text, statement.text);
      assert.equal(get.body.result.structuredContent.untrusted, true);
      const search = await call(base, auditor, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'source_search', arguments: { q: statement.id } },
      });
      assert.equal(search.body.result.structuredContent.untrusted, true);
      assert.equal(search.body.result.structuredContent.matches[0].sha256.length, 64);

      const blankQuery = await call(base, auditor, {
        jsonrpc: '2.0', id: 40, method: 'tools/call',
        params: { name: 'source_search', arguments: { q: '   ' } },
      });
      assert.equal(blankQuery.body.error.code, -32602);

      for (const role of ['analyst', 'auditor', 'watcher']) {
        const forged = broker.registerJobToken({
          jobId: `forged-${role}`,
          role,
          allowedTools: ['tracker_search'],
          workspaceDir: workspace,
          scenario: 'injection-storm',
          clock: meta.clock,
        });
        const denied = await call(base, forged, {
          jsonrpc: '2.0', id: 5, method: 'tools/call',
          params: { name: 'tracker_search', arguments: {} },
        });
        assert.equal(denied.status, 403);
      }
      const raw = structuredClone(loadRolesManifest()) as any;
      raw.roles.watcher.mcp_tools = ['tracker_search'];
      assert.ok(validateRolesManifest(raw).errors.some((e) => e.includes('orchestrator-only MCP tool')));

      const auditEntries = fs.readFileSync(audit, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const connectorEntries = auditEntries.filter((entry) => ['source_get', 'source_search'].includes(entry.tool));
      assert.ok(connectorEntries.length >= 2);
      assert.equal(connectorEntries.every((entry) => entry.untrusted === true), true);
    } finally {
      await broker.close();
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('source connectors refuse an inventory symlink outside the workspace', async () => {
  const parent = tempDir('day5-symlink-');
  const workspace = path.join(parent, 'workspace');
  try {
    fs.mkdirSync(path.join(workspace, 'inputs'), { recursive: true });
    const outside = path.join(parent, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({ statements: [{ id: 'outside', file: 'outside', text: 'outside' }] }));
    fs.symlinkSync(outside, path.join(workspace, 'inputs', 'statement-inventory.json'));
    const conn = await connectorToken(workspace, 'analyst', ['source_get', 'source_search']);
    try {
      for (const [id, args] of [['source_get', { id: 'outside' }], ['source_search', { q: 'outside' }]] as const) {
        const result = await call(conn.base, conn.token, {
          jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: id, arguments: args },
        });
        assert.equal(result.body.result.isError, true);
      }
    } finally {
      await conn.broker.close();
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
