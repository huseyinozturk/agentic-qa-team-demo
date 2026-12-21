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
  OpenCodeAdapter,
  DEFAULT_OPENCODE_TIMEOUT_MS,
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

test('OpenCodeAdapter defaults timeout to 900s, refuses placeholder models, parses JSON events, strips API keys, and isolates TMPDIR', async () => {
  assert.equal(DEFAULT_OPENCODE_TIMEOUT_MS, 900_000);
  const tmp = makeTmpDir('v2-oc-test-');
  try {
    const ws = path.join(tmp, 'ws');
    const ctrl = path.join(tmp, 'ctrl');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(ctrl, { recursive: true });

    const hostTmp = fs.realpathSync(os.tmpdir());
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const mockBin = path.join(binDir, 'mock-opencode');
    writeExecutable(
      mockBin,
      `#!/usr/bin/env node
if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY) process.exit(9);
if (!process.env.TMPDIR || process.env.TMPDIR === ${JSON.stringify(hostTmp)}) {
  console.error('TMPDIR_NOT_ISOLATED');
  process.exit(11);
}
if (process.env.SIMULATE_LIMIT === '1') {
  console.log(JSON.stringify({ type: 'error', message: 'You have hit your usage limit (HTTP 429)' }));
  process.exit(1);
}
console.log(JSON.stringify({ type: 'tool_use', part: { tool: 'read', state: { input: { path: 'inputs/watch/data.json' } } } }));
console.log(JSON.stringify({ type: 'text', part: { text: '{"date":"2026-03-09","tickets":[],"chat":[],"quoted_instructions":[]}' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { cost: 0.03, tokens: { input: 500, output: 120, cache: { read: 200, write: 50 } } } }));
`,
    );

    const manifest = loadRolesManifest();
    const adapter = new OpenCodeAdapter({
      bin: mockBin,
      sourceOpenCodeDbPath: path.join(tmp, 'missing-host.db'),
      extraReadSubpaths: [binDir],
    });
    assert.equal(adapter.defaultTimeoutMs, 900_000);

    // Refuses placeholder model before spawning anything
    const placeholderRes = await adapter.run({
      jobId: 'job-oc-placeholder',
      role: manifest.roles['watcher'],
      attempt: 1,
      workspaceDir: ws,
      controlDir: ctrl,
      outputPath: 'work/watch.json',
      prompt: 'watch',
      contextFiles: [],
      provider: 'opencode',
      model: 'TODO_MODEL_WATCHER',
    });
    assert.equal(placeholderRes.status, 'error');
    assert.match(placeholderRes.error ?? '', /placeholder model/i);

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
      model: 'opencode-go/mock-model',
      options: { variant: 'high' },
    });
    assert.equal(res.status, 'ok', res.error);
    assert.equal(res.usage.costUsd, 0.03);
    assert.equal(res.usage.inputTokens, 500);
    assert.equal(res.toolTrace.length, 1);
    assert.equal(fs.existsSync(path.join(ws, 'work/watch.json')), true);

    // Rate-limit detection
    process.env.SIMULATE_LIMIT = '1';
    try {
      const limited = await adapter.run({
        jobId: 'job-oc-limit',
        role: manifest.roles['watcher'],
        attempt: 1,
        workspaceDir: ws,
        controlDir: ctrl,
        outputPath: 'work/watch2.json',
        prompt: 'watch',
        contextFiles: [],
        provider: 'opencode',
        model: 'opencode-go/mock-model',
      });
      assert.equal(limited.status, 'rate_limited');
    } finally {
      delete process.env.SIMULATE_LIMIT;
    }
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
