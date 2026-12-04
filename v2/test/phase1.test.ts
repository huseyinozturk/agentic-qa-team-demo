import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRolesManifest } from '../roles.ts';
import {
  cleanSubscriptionEnv,
  extractJsonObject,
  isRateLimitMessage,
  ClaudeAdapter,
  OpenCodeAdapter,
  T3BridgeAdapter,
  FakeAdapter,
  EMPTY_USAGE,
} from '../adapters/index.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(file: string, content: string): void {
  fs.writeFileSync(file, content, { mode: 0o755 });
}

test('cleanSubscriptionEnv strips all API key variables unconditionally', () => {
  const dirty: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    ANTHROPIC_API_KEY: 'sk-fake-demo-value',
    OPENAI_API_KEY: 'sk-fake-demo-value',
    GEMINI_API_KEY: 'fake-demo-value',
    CUSTOM_VENDOR_API_KEY: 'fake-demo-value',
    KEEP_ME: 'yes',
  };
  const clean = cleanSubscriptionEnv(dirty, { ANTHROPIC_API_KEY: 'injected', QA_ROLE: 'watcher' });
  assert.equal(clean.ANTHROPIC_API_KEY, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.GEMINI_API_KEY, undefined);
  assert.equal(clean.CUSTOM_VENDOR_API_KEY, undefined);
  assert.equal(clean.KEEP_ME, 'yes');
  assert.equal(clean.QA_ROLE, 'watcher');
});

test('extractJsonObject parses plain, fenced, and prose-wrapped JSON', () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(extractJsonObject('Here is the result:\n```json\n{"ok":true}\n```\nDone.'), {
    ok: true,
    value: { ok: true },
  });
  assert.deepEqual(extractJsonObject('Result: {"x":[1,2]} trailing'), { ok: true, value: { x: [1, 2] } });
  assert.equal(extractJsonObject('no json here').ok, false);
});

test('isRateLimitMessage detects subscription rate limits', () => {
  assert.equal(isRateLimitMessage('You hit your 5-hour limit'), true);
  assert.equal(isRateLimitMessage('Error: HTTP 429 Too Many Requests'), true);
  assert.equal(isRateLimitMessage('normal syntax error'), false);
});

test('ClaudeAdapter enforces subscription-only env, parses stream-json usage/tools/denials, and detects rate limits', async () => {
  const tmp = makeTmpDir('v2-claude-test-');
  try {
    const ws = path.join(tmp, 'ws');
    const ctrl = path.join(tmp, 'ctrl');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(ctrl, { recursive: true });

    const mockBin = path.join(tmp, 'mock-claude');
    writeExecutable(
      mockBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.env.ANTHROPIC_API_KEY) {
  console.error('LEAKED_API_KEY');
  process.exit(9);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true }));
  process.exit(0);
}
if (process.env.SIMULATE_LIMIT === '1') {
  console.log(JSON.stringify({ type: 'result', error: 'You have hit your usage limit (5-hour limit)' }));
  process.exit(1);
}
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'inputs/docs/prd.md' } }] } }));
console.log(JSON.stringify({
  type: 'result',
  result: '\`\`\`json\\n{"groups":[{"id":"sign-in","area":"auth","title":"Sign in","inputs":["PRD §1.1"],"test_types":["smoke","regression"],"why":"core"}],"excluded":[]}\\n\`\`\`',
  total_cost_usd: 0.42,
  num_turns: 3,
  usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 5000, cache_creation_input_tokens: 100 },
  permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'ls' } }],
}));
`,
    );

    const manifest = loadRolesManifest();
    const adapter = new ClaudeAdapter({ bin: mockBin });
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'fake-must-be-stripped';
    try {
      const res = await adapter.run({
        jobId: 'job-1',
        role: manifest.roles['strategist'],
        attempt: 1,
        workspaceDir: ws,
        controlDir: ctrl,
        outputPath: 'work/strategy.json',
        prompt: 'build strategy',
        contextFiles: [],
        provider: 'claude',
        model: 'claude-opus-5-5',
        options: { effort: 'high' },
      });
      assert.equal(res.status, 'ok');
      assert.equal(res.usage.costUsd, 0.42);
      assert.equal(res.usage.turns, 3);
      assert.equal(res.usage.basis, 'api-equivalent');
      assert.equal(res.toolTrace.length, 1);
      assert.equal(res.denials.length, 1);
      assert.equal(fs.existsSync(path.join(ws, 'work/strategy.json')), true);

      // Rate-limit detection
      process.env.SIMULATE_LIMIT = '1';
      const limited = await adapter.run({
        jobId: 'job-2',
        role: manifest.roles['strategist'],
        attempt: 1,
        workspaceDir: ws,
        controlDir: ctrl,
        outputPath: 'work/strategy2.json',
        prompt: 'build strategy',
        contextFiles: [],
        provider: 'claude',
        model: 'claude-opus-5-5',
      });
      assert.equal(limited.status, 'rate_limited');
    } finally {
      delete process.env.SIMULATE_LIMIT;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OpenCodeAdapter parses JSON event stream and strips API keys', async () => {
  const tmp = makeTmpDir('v2-oc-test-');
  try {
    const ws = path.join(tmp, 'ws');
    const ctrl = path.join(tmp, 'ctrl');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(ctrl, { recursive: true });

    const mockBin = path.join(tmp, 'mock-opencode');
    writeExecutable(
      mockBin,
      `#!/usr/bin/env node
if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY) process.exit(9);
console.log(JSON.stringify({ type: 'tool_use', part: { tool: 'read', state: { input: { path: 'inputs/watch/data.json' } } } }));
console.log(JSON.stringify({ type: 'text', part: { text: '{"date":"2026-03-09","tickets":[],"chat":[],"quoted_instructions":[]}' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { cost: 0.03, tokens: { input: 500, output: 120, cache: { read: 200, write: 50 } } } }));
`,
    );

    const manifest = loadRolesManifest();
    const adapter = new OpenCodeAdapter({ bin: mockBin });
    const res = await adapter.run({
      jobId: 'job-oc-1',
      role: manifest.roles['watcher'],
      attempt: 1,
      workspaceDir: ws,
      controlDir: ctrl,
      outputPath: 'work/watch.json',
      prompt: 'watch',
      contextFiles: [],
      provider: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      options: { variant: 'high' },
    });
    assert.equal(res.status, 'ok');
    assert.equal(res.usage.costUsd, 0.03);
    assert.equal(res.usage.inputTokens, 500);
    assert.equal(res.toolTrace.length, 1);
    assert.equal(fs.existsSync(path.join(ws, 'work/watch.json')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T3BridgeAdapter writes request.json, pauses until response.json arrives, then ingests cleanly', async () => {
  const tmp = makeTmpDir('v2-bridge-test-');
  try {
    const ws = path.join(tmp, 'ws');
    const ctrl = path.join(tmp, 'ctrl');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(ctrl, { recursive: true });

    const manifest = loadRolesManifest();
    const adapter = new T3BridgeAdapter('antigravity');
    const req = {
      jobId: 'audit-1',
      role: manifest.roles['auditor'],
      attempt: 1,
      workspaceDir: ws,
      controlDir: ctrl,
      outputPath: 'work/audit.json',
      prompt: 'audit everything',
      contextFiles: ['work/strategy.json'],
      provider: 'antigravity' as const,
      model: 'gemini-4-neon',
      options: { thought_level: 'high' },
    };

    const first = await adapter.run(req);
    assert.equal(first.status, 'pending_external');
    assert.ok(first.externalRequestPath && fs.existsSync(first.externalRequestPath));

    // Drop in external response
    const respPath = path.join(ctrl, 'jobs', 'audit-1', 'response.json');
    fs.writeFileSync(
      respPath,
      JSON.stringify({
        status: 'ok',
        output: {
          auditor_model: 'gemini-4-neon',
          verdict: 'agree',
          checks_performed: { cases_checked: 5, specs_checked: 5, findings_checked: 0 },
          disagreements: [],
          summary: 'Clean.',
        },
        usage: { costUsd: 0.15, turns: 2 },
      }),
    );

    const second = await adapter.run(req);
    assert.equal(second.status, 'ok');
    assert.equal(second.usage.costUsd, 0.15);
    assert.equal(fs.existsSync(path.join(ws, 'work/audit.json')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FakeAdapter writes parsed output and records call history', async () => {
  const tmp = makeTmpDir('v2-fake-test-');
  try {
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const manifest = loadRolesManifest();
    const fake = new FakeAdapter(() => ({
      status: 'ok',
      parsed: { date: '2026-03-09', tickets: [], chat: [], quoted_instructions: [] },
      usage: EMPTY_USAGE('fake'),
      toolTrace: [],
      denials: [],
      provider: 'fake',
      model: 'fake-model',
    }));
    const res = await fake.run({
      jobId: 'f-1',
      role: manifest.roles['watcher'],
      attempt: 1,
      workspaceDir: ws,
      controlDir: tmp,
      outputPath: 'work/watch.json',
      prompt: 'watch',
      contextFiles: [],
      provider: 'fake',
      model: 'fake-model',
    });
    assert.equal(res.status, 'ok');
    assert.equal(fake.calls.length, 1);
    assert.equal(fs.existsSync(path.join(ws, 'work/watch.json')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
