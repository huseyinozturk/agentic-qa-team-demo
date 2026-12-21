import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadBuiltinTokenMartProfile,
  loadTargetProfile,
  validateTargetProfile,
  type TargetProfile,
} from '../profile.ts';
import {
  loadRolesManifest,
  mergeProfileModels,
  priceForModel,
  validateRolesManifest,
  type RolesManifest,
} from '../roles.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  cleanSubscriptionEnv,
  createEgressProxy,
  postJsonViaProxy,
  providerAllowedHosts,
  runNativeJob,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';
import { selectSandboxBackend, runSandboxedCommand } from '../adapters/sandbox-backend.ts';
import { archiveAttempt } from '../orchestrator/archive.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { buildRunReport, renderRunReportMarkdown } from '../report.ts';

// ------------------------------------------------------------------ helpers

type StubRequest = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
type StubReply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };
type Stub = {
  port: number;
  url: string;
  requests: StubRequest[];
  close: () => Promise<void>;
};

async function startStub(
  handler: (req: StubRequest, index: number) => StubReply | Promise<StubReply>,
): Promise<Stub> {
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const entry: StubRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(entry);
      try {
        const reply = await handler(entry, requests.length - 1);
        const status = reply.status ?? 200;
        const payload = reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body ?? {});
        res.writeHead(status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
        res.end(payload);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function rawProfileWithModels(models: Record<string, unknown>): Record<string, any> {
  const raw = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
  raw.models = models;
  return raw;
}

function profileWithModels(models: Record<string, unknown>): TargetProfile {
  const result = validateTargetProfile(rawProfileWithModels(models));
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

type NativeFixture = {
  base: string;
  ws: string;
  ctrl: string;
  cleanup: () => void;
};

function makeNativeWorkspace(prefix = 'v2-native-driver-'): NativeFixture {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const ws = path.join(base, 'workspace');
  const ctrl = path.join(base, 'control');
  for (const dir of ['inputs/docs', 'inputs/designs', 'inputs/tracker', 'work/cases', 'work/automation', 'e2e/web', 'app-facts']) {
    fs.mkdirSync(path.join(ws, dir), { recursive: true });
  }
  fs.mkdirSync(ctrl, { recursive: true });
  fs.writeFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), JSON.stringify({ statements: [] }) + '\n');
  fs.writeFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), JSON.stringify({ tickets: [], active_sprints: [] }) + '\n');
  fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), '# PRD\nThe cart shows the total. Requirement R1.\n');
  fs.writeFileSync(path.join(ws, 'inputs', 'source-hierarchy.md'), '# Source hierarchy\n');
  fs.writeFileSync(path.join(ws, 'inputs', 'secret.txt'), 'OUTSIDE-READS-SCOPE-MARKER\n');
  fs.writeFileSync(path.join(ws, 'inputs', 'env-capabilities.json'), JSON.stringify({ services: [] }) + '\n');
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'support.ts'), 'export const support = true;\n');
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'README.md'), '# Support helpers\n');
  fs.writeFileSync(path.join(ws, 'app-facts', 'urls.json'), JSON.stringify({ web: 'http://127.0.0.1:5173' }) + '\n');
  fs.writeFileSync(path.join(ws, 'app-facts', 'testids.json'), JSON.stringify({ static: ['signed-in-email-text'], dynamic: [] }) + '\n');
  fs.writeFileSync(path.join(ws, 'work', 'cases', 'auth.json'), JSON.stringify(authCasesOutput()) + '\n');
  fs.writeFileSync(path.join(ws, 'work', 'outside-write-marker.json'), '{"untouched":true}\n');
  return { base, ws, ctrl, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function setEnv(entries: Record<string, string | undefined>): () => void {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(entries)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function strategyOutput(ticketKeys: string[] = []): Record<string, unknown> {
  return {
    groups: [
      {
        id: 'sign-in',
        area: 'auth',
        title: 'Sign in',
        inputs: ['PRD §1.1', 'API §1.1', ...ticketKeys],
        test_types: ['smoke', 'regression', 'api'],
        why: 'Core entry path',
      },
    ],
    excluded: [],
  };
}

function authCasesOutput(): Record<string, unknown> {
  return {
    area: 'auth',
    rules: [
      { rule_id: 'R-AUTH-1', source: 'PRD §1.1', condition: 'sign in', expected: 'signed in' },
      { rule_id: 'R-AUTH-2', source: 'API §1.1', condition: 'request code', expected: 'HTTP 200' },
    ],
    cases: [
      {
        id: 'signin-001',
        title: 'Sign in UI',
        type: 'smoke',
        suite: 'smoke',
        group: 'sign-in',
        tickets: [],
        status: 'ready',
        covers_rules: ['R-AUTH-1'],
        can_fail_rationale: 'Fails if sign-in does not complete',
        steps: [
          {
            kind: 'check',
            action: 'sign in',
            expected: 'signed in',
            sources: ['PRD §1.1'],
            items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'signed-in email shown', source: 'PRD §1.1' }],
            ui_testids: ['signed-in-email-text'],
          },
        ],
      },
      {
        id: 'signin-002',
        title: 'Request code API',
        type: 'api',
        suite: 'regression',
        group: 'sign-in',
        tickets: [],
        status: 'ready',
        covers_rules: ['R-AUTH-2'],
        can_fail_rationale: 'Fails if the code endpoint is unavailable',
        steps: [
          {
            kind: 'check',
            action: 'POST /otp/request',
            expected: 'HTTP 200',
            sources: ['API §1.1'],
            items: [{ id: 'signin-002.1.a', kind: 'expectation', text: 'returns HTTP 200', source: 'API §1.1' }],
          },
        ],
      },
    ],
    clarifications: [],
  };
}

function auditOutput(): Record<string, unknown> {
  return {
    auditor_model: 'gpt-auditor-test',
    verdict: 'agree',
    checks_performed: { cases_checked: 2, specs_checked: 2, findings_checked: 0 },
    disagreements: [],
    summary: 'Deterministic checks agree.',
  };
}

function activeTicketKeys(ws: string): string[] {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs/tracker/all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  return tracker.tickets
    .filter((ticket) => ticket.status !== 'done' && ticket.type !== 'chore' && ticket.type !== 'task')
    .map((ticket) => ticket.key);
}

function fakeNonNativeHandler(ws: string) {
  return (req: JobRequest): AdapterResult => {
    const usage = { ...EMPTY_USAGE('fake'), turns: 1, durationMs: 1 };
    const base = { usage, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    if (req.role.id === 'watcher') {
      return {
        status: 'ok',
        parsed: { date: '2026-03-09', tickets: [], chat: [], quoted_instructions: [] },
        ...base,
      };
    }
    if (req.role.id === 'strategist') {
      return { status: 'ok', parsed: strategyOutput(activeTicketKeys(ws)), ...base };
    }
    if (req.role.id === 'analyst') {
      return { status: 'ok', parsed: authCasesOutput(), ...base };
    }
    if (req.role.id === 'auditor') {
      return { status: 'ok', parsed: auditOutput(), ...base };
    }
    if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
      const kind = req.role.id === 'automation-api' ? 'api' : 'web';
      const caseId = kind === 'api' ? 'signin-002' : 'signin-001';
      const itemId = kind === 'api' ? 'signin-002.1.a' : 'signin-001.1.a';
      const specPath = `e2e/web/${caseId}-auto.spec.ts`;
      fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, specPath),
        `// case: ${caseId}\n// tickets: [none]\n// name: native test\n// tags: [regression]\ntest('${caseId}', async () => {\n  expect(res.status, '${itemId}').toBe(200);\n});\n`,
      );
      return {
        status: 'ok',
        parsed: {
          kind,
          area: 'auth',
          specs: [
            {
              case_id: caseId,
              spec_path: specPath,
              state: 'verified',
              run_id: `run-${caseId}`,
              evidence: 'passed live',
              checked_rules: [kind === 'api' ? 'R-AUTH-2' : 'R-AUTH-1'],
            },
          ],
        },
        ...base,
      };
    }
    if (req.role.id === 'testability-judge') {
      return { status: 'ok', parsed: { decisions: [] }, ...base };
    }
    if (req.role.id === 'triage-drafter') {
      return { status: 'ok', parsed: { findings: [], drafts: [] }, ...base };
    }
    throw new Error(`unexpected fake role: ${req.role.id}`);
  };
}

function cleanSuite() {
  return Promise.resolve([
    { caseId: 'signin-001', ok: true },
    { caseId: 'signin-002', ok: true },
  ]);
}

function providerProfile(models: {
  providerId: string;
  driver: string;
  baseUrl: string;
  apiKeyEnv?: string;
  billing: 'subscription' | 'api-capped' | 'self-hosted';
  roleId: string;
  model: string;
  family: string;
  usdCap?: number;
  prices?: Record<string, Record<string, number>>;
}): TargetProfile {
  return profileWithModels({
    providers: {
      [models.providerId]: {
        driver: models.driver,
        base_url: models.baseUrl,
        ...(models.apiKeyEnv ? { api_key_env: models.apiKeyEnv } : {}),
        billing: models.billing,
      },
    },
    roles: {
      [models.roleId]: {
        provider: models.providerId,
        model: models.model,
        model_family: models.family,
        billing: models.billing,
        ...(models.usdCap === undefined ? {} : { usd_cap: models.usdCap }),
      },
    },
    ...(models.prices ? { prices: models.prices } : {}),
  });
}

function toolTurnMessages(role: 'strategist' | 'analyst' | 'auditor'): Array<{ name: string; arguments: Record<string, unknown> }> {
  if (role === 'strategist') {
    return [
      { name: 'read_file', arguments: { path: 'inputs/statement-inventory.json' } },
      { name: 'validate_output', arguments: {} },
    ];
  }
  if (role === 'analyst') {
    return [
      { name: 'read_file', arguments: { path: 'inputs/docs/prd.md' } },
      { name: 'validate_output', arguments: {} },
    ];
  }
  return [
    { name: 'read_file', arguments: { path: 'inputs/docs/prd.md' } },
    { name: 'validate_output', arguments: {} },
  ];
}

// ------------------------------------------------------------------ driver tests

test('native drivers relay read_file + validate_output tools, extract final JSON, and meter exact tokens/USD', async () => {
  const fixture = makeNativeWorkspace('v2-native-drivers-');
  const cleanupEnv = setEnv({
    QA_KEY_STRATEGIST_ANTHROPIC: 'test-key-anthropic-strategist',
    QA_KEY_STRATEGIST_OPENAI: 'test-key-openai-strategist',
    QA_KEY_STRATEGIST_GEMINI: 'test-key-gemini-strategist',
    QA_KEY_STRATEGIST_COMPAT: 'test-key-compat-strategist',
  });
  const stubs: Stub[] = [];
  try {
    const cases: Array<{
      driver: 'anthropic' | 'openai' | 'openai-compatible' | 'gemini';
      env: string;
      expectedKeyHeader: 'x-api-key' | 'authorization' | 'x-goog-api-key';
      expectedPath: RegExp;
      usageTurn1: Record<string, unknown>;
      usageTurn2: Record<string, unknown>;
      expectedInput: number;
      expectedCost: number;
      expectedCacheWrite: number;
    }> = [
      {
        driver: 'anthropic',
        env: 'QA_KEY_STRATEGIST_ANTHROPIC',
        expectedKeyHeader: 'x-api-key',
        expectedPath: /^\/v1\/messages$/,
        usageTurn1: { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 100 },
        usageTurn2: { input_tokens: 600, output_tokens: 400 },
        // input_tokens excludes cache reads: 1000*3 + 500*15 + 200*0.3 + 100*3.75 per MTok.
        expectedInput: 1000,
        expectedCost: 0.010935,
        expectedCacheWrite: 100,
      },
      {
        driver: 'openai',
        env: 'QA_KEY_STRATEGIST_OPENAI',
        expectedKeyHeader: 'authorization',
        expectedPath: /^\/v1\/chat\/completions$/,
        usageTurn1: { prompt_tokens: 400, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 200 } },
        usageTurn2: { prompt_tokens: 600, completion_tokens: 400 },
        // prompt_tokens includes the 200 cached tokens: they are priced once, at
        // the cache-read rate (800*3 + 500*15 + 200*0.3 per MTok), not twice.
        expectedInput: 800,
        expectedCost: 0.00996,
        expectedCacheWrite: 0,
      },
      {
        driver: 'openai-compatible',
        env: 'QA_KEY_STRATEGIST_COMPAT',
        expectedKeyHeader: 'authorization',
        expectedPath: /^\/v1\/chat\/completions$/,
        usageTurn1: { prompt_tokens: 400, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 200 } },
        usageTurn2: { prompt_tokens: 600, completion_tokens: 400 },
        // prompt_tokens includes the 200 cached tokens: they are priced once, at
        // the cache-read rate (800*3 + 500*15 + 200*0.3 per MTok), not twice.
        expectedInput: 800,
        expectedCost: 0.00996,
        expectedCacheWrite: 0,
      },
      {
        driver: 'gemini',
        env: 'QA_KEY_STRATEGIST_GEMINI',
        expectedKeyHeader: 'x-goog-api-key',
        expectedPath: /^\/v1beta\/models\/gemini-test-model:generateContent$/,
        usageTurn1: { promptTokenCount: 400, candidatesTokenCount: 100, cachedContentTokenCount: 200 },
        usageTurn2: { promptTokenCount: 600, candidatesTokenCount: 400 },
        // promptTokenCount includes cachedContentTokenCount, as for OpenAI.
        expectedInput: 800,
        expectedCost: 0.00996,
        expectedCacheWrite: 0,
      },
    ];
    for (const spec of cases) {
      const expectedKey = process.env[spec.env]!;
      const stub = await startStub((_req, index) => {
        const tools = toolTurnMessages('strategist');
        if (index === 0) {
          if (spec.driver === 'anthropic') {
            return {
              body: {
                content: tools.map((tool, i) => ({
                  type: 'tool_use',
                  id: `toolu_${i}`,
                  name: tool.name,
                  input: tool.arguments,
                })),
                usage: spec.usageTurn1,
                stop_reason: 'tool_use',
              },
            };
          }
          if (spec.driver === 'gemini') {
            return {
              body: {
                candidates: [
                  {
                    content: {
                      parts: tools.map((tool) => ({ functionCall: { name: tool.name, args: tool.arguments } })),
                    },
                    finishReason: 'STOP',
                  },
                ],
                usageMetadata: spec.usageTurn1,
              },
            };
          }
          return {
            body: {
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: tools.map((tool, i) => ({
                      id: `call_${i}`,
                      type: 'function',
                      function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
                    })),
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: spec.usageTurn1,
            },
          };
        }
        const text = `Prepared result:\n\`\`\`json\n${JSON.stringify(strategyOutput())}\n\`\`\``;
        if (spec.driver === 'anthropic') {
          return { body: { content: [{ type: 'text', text }], usage: spec.usageTurn2, stop_reason: 'end_turn' } };
        }
        if (spec.driver === 'gemini') {
          return {
            body: {
              candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
              usageMetadata: spec.usageTurn2,
            },
          };
        }
        return {
          body: {
            choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: spec.usageTurn2,
          },
        };
      });
      stubs.push(stub);
      const profile = providerProfile({
        providerId: 'strategist_provider',
        driver: spec.driver,
        baseUrl: stub.url,
        apiKeyEnv: spec.env,
        billing: 'api-capped',
        roleId: 'strategist',
        model: spec.driver === 'gemini' ? 'gemini-test-model' : spec.driver === 'anthropic' ? 'claude-test-model' : 'gpt-test-model',
        family: spec.driver === 'anthropic' ? 'test-anthropic' : spec.driver === 'gemini' ? 'test-google' : 'test-openai',
        usdCap: 1,
        prices: {
          [spec.driver === 'gemini' ? 'gemini-test-model' : spec.driver === 'anthropic' ? 'claude-test-model' : 'gpt-test-model']: {
            input_per_mtok: 3,
            output_per_mtok: 15,
            cache_read_per_mtok: 0.3,
            cache_write_per_mtok: 3.75,
          },
        },
      });
      const merged = mergeProfileModels(loadRolesManifest(), profile);
      if ('errors' in merged) throw new Error(merged.errors.join('\n'));
      const role = merged.manifest.roles['strategist'];
      const providerConfig = merged.providers['strategist_provider'];
      const modelPrice = priceForModel(merged.prices, role.model);
      assert.ok(modelPrice);
      const req: JobRequest = {
        jobId: `driver-${spec.driver}`,
        role,
        attempt: 1,
        workspaceDir: fixture.ws,
        controlDir: fixture.ctrl,
        outputPath: 'work/strategy.json',
        prompt: 'Return the strategy JSON.',
        contextFiles: [],
        gateContext: { statements: [], tickets: [], active_sprints: [] },
        provider: role.provider,
        model: role.model,
        providerConfig,
        modelPrice,
      };
      const res = await runNativeJob(req);
      assert.equal(res.status, 'ok', `${spec.driver}: ${res.error}`);
      assert.deepEqual(res.parsed, strategyOutput());
      assert.equal(fs.existsSync(path.join(fixture.ws, 'work/strategy.json')), true);
      assert.equal(res.usage.inputTokens, spec.expectedInput, spec.driver);
      assert.equal(res.usage.outputTokens, 500, spec.driver);
      assert.equal(res.usage.cacheReadTokens, 200, spec.driver);
      assert.equal(res.usage.cacheCreationTokens, spec.expectedCacheWrite, spec.driver);
      assert.equal(res.usage.turns, 2, spec.driver);
      assert.equal(res.usage.basis, 'api-billed', spec.driver);
      assert.equal(res.usage.costUsd, spec.expectedCost, `${spec.driver} cost`);
      assert.equal(stub.requests.length, 2, `${spec.driver} turn count`);
      for (const request of stub.requests) {
        assert.match(request.url, spec.expectedPath);
        const header = request.headers[spec.expectedKeyHeader];
        if (spec.expectedKeyHeader === 'authorization') assert.equal(header, `Bearer ${expectedKey}`);
        else assert.equal(header, expectedKey);
      }
      // The second request carries tool results, including the read file content.
      assert.match(stub.requests[1].body, /statements/);
      const traceTools = res.toolTrace.map((entry) => entry.tool);
      assert.deepEqual(traceTools, ['read', 'validate_output']);
      assert.match(res.toolTrace[0].input, /"filePath":"inputs\/statement-inventory\.json"/);
      const brokerAudit = fs.readFileSync(path.join(fixture.ctrl, 'broker-audit.jsonl'), 'utf8');
      assert.match(brokerAudit, /"tool":"validate_output"/);
      // The worker never sees the model API key; it refused to start otherwise.
      assert.equal(JSON.stringify(providerConfig).includes(expectedKey), false);
      fs.rmSync(path.join(fixture.ws, 'work/strategy.json'), { force: true });
      fs.rmSync(path.join(fixture.ctrl, 'broker-audit.jsonl'), { force: true });
      fs.rmSync(path.join(fixture.ctrl, 'egress.jsonl'), { force: true });
    }
  } finally {
    cleanupEnv();
    await Promise.all(stubs.map((stub) => stub.close()));
    fixture.cleanup();
  }
});

test('native drivers map HTTP 429 to rate_limited for every provider driver', async () => {
  const fixture = makeNativeWorkspace('v2-native-429-');
  const cleanupEnv = setEnv({
    QA_KEY_429_ANTHROPIC: 'test-key-429-anthropic',
    QA_KEY_429_OPENAI: 'test-key-429-openai',
    QA_KEY_429_COMPAT: 'test-key-429-compat',
    QA_KEY_429_GEMINI: 'test-key-429-gemini',
  });
  const stubs: Stub[] = [];
  try {
    const cases: Array<{ driver: 'anthropic' | 'openai' | 'openai-compatible' | 'gemini'; env: string; model: string }> = [
      { driver: 'anthropic', env: 'QA_KEY_429_ANTHROPIC', model: 'claude-rate-test' },
      { driver: 'openai', env: 'QA_KEY_429_OPENAI', model: 'gpt-rate-test' },
      { driver: 'openai-compatible', env: 'QA_KEY_429_COMPAT', model: 'local-rate-test' },
      { driver: 'gemini', env: 'QA_KEY_429_GEMINI', model: 'gemini-rate-test' },
    ];
    for (const spec of cases) {
      const stub = await startStub(() => ({
        status: 429,
        body: { error: { message: 'rate limit exceeded' } },
      }));
      stubs.push(stub);
      const profile = providerProfile({
        providerId: 'rate_provider',
        driver: spec.driver,
        baseUrl: stub.url,
        apiKeyEnv: spec.env,
        billing: 'api-capped',
        roleId: 'strategist',
        model: spec.model,
        family: 'test-rate-family',
        usdCap: 1,
        prices: { [spec.model]: { input_per_mtok: 1, output_per_mtok: 2 } },
      });
      const merged = mergeProfileModels(loadRolesManifest(), profile);
      if ('errors' in merged) throw new Error(merged.errors.join('\n'));
      const role = merged.manifest.roles['strategist'];
      const res = await runNativeJob({
        jobId: `rate-${spec.driver}`,
        role,
        attempt: 1,
        workspaceDir: fixture.ws,
        controlDir: fixture.ctrl,
        outputPath: 'work/strategy.json',
        prompt: 'Return the strategy JSON.',
        contextFiles: [],
        provider: role.provider,
        model: role.model,
        providerConfig: merged.providers['rate_provider'],
        modelPrice: priceForModel(merged.prices, role.model),
      });
      assert.equal(res.status, 'rate_limited', `${spec.driver}: ${res.error}`);
      assert.match(res.error ?? '', /429|rate limit/i, spec.driver);
      assert.equal(res.usage.turns, 0, spec.driver);
      assert.equal(res.usage.costUsd, 0, spec.driver);
      assert.equal(fs.existsSync(path.join(fixture.ws, 'work/strategy.json')), false, spec.driver);
    }
  } finally {
    cleanupEnv();
    await Promise.all(stubs.map((stub) => stub.close()));
    fixture.cleanup();
  }
});

test('native driver refuses HTTP redirects fail-closed without following them', async () => {
  const fixture = makeNativeWorkspace('v2-native-redirect-');
  const cleanupEnv = setEnv({ QA_KEY_REDIRECT: 'test-key-redirect' });
  const targetStub = await startStub(() => ({ body: { content: [{ type: 'text', text: '{"unexpected":true}' }] } }));
  const redirectStub = await startStub(() => ({
    status: 302,
    headers: { location: `${targetStub.url}/redirected` },
    body: { error: { message: 'moved' } },
  }));
  try {
    const profile = providerProfile({
      providerId: 'redirect_provider',
      driver: 'anthropic',
      baseUrl: redirectStub.url,
      apiKeyEnv: 'QA_KEY_REDIRECT',
      billing: 'api-capped',
      roleId: 'strategist',
      model: 'claude-redirect-test',
      family: 'test-redirect-family',
      usdCap: 1,
      prices: { 'claude-redirect-test': { input_per_mtok: 1, output_per_mtok: 2 } },
    });
    const merged = mergeProfileModels(loadRolesManifest(), profile);
    if ('errors' in merged) throw new Error(merged.errors.join('\n'));
    const role = merged.manifest.roles['strategist'];
    const res = await runNativeJob({
      jobId: 'redirect-job',
      role,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/strategy.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: role.provider,
      model: role.model,
      providerConfig: merged.providers['redirect_provider'],
      modelPrice: priceForModel(merged.prices, role.model),
    });
    assert.equal(res.status, 'error');
    assert.match(res.error ?? '', /redirect \(302\)/i);
    assert.equal(redirectStub.requests.length, 1);
    assert.equal(targetStub.requests.length, 0, 'redirect target must never be contacted');
  } finally {
    cleanupEnv();
    await redirectStub.close();
    await targetStub.close();
    fixture.cleanup();
  }
});

test('EgressProxy and providerAllowedHosts lock to the base_url host and log denials', async () => {
  assert.deepEqual(providerAllowedHosts('http://127.0.0.1:11434/v1'), ['127.0.0.1']);
  assert.deepEqual(providerAllowedHosts('https://api.example.test/v1'), ['api.example.test']);
  assert.throws(() => providerAllowedHosts('http://api.example.test'), /allowed only for loopback|http only for loopback/);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-egress-')));
  const auditLog = path.join(base, 'egress.jsonl');
  const directAudit = path.join(base, 'direct-egress.jsonl');
  const stub = await startStub(() => ({ body: { ok: true } }));
  let proxy: ReturnType<typeof createEgressProxy> | undefined;
  try {
    proxy = createEgressProxy({
      job: 'native-egress',
      allowedHosts: providerAllowedHosts(stub.url),
      allowedPorts: [stub.port],
      auditLog,
    });
    const address = await proxy.listen();
    const connect = (target: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = net.connect(address.port, '127.0.0.1');
        let reply = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          reply += chunk;
          if (reply.includes('\r\n\r\n')) socket.end();
        });
        socket.once('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
        socket.once('error', reject);
        socket.once('close', () => resolve(reply));
      });
    assert.match(await connect(`localhost:${stub.port}`), /403 Forbidden/);
    assert.match(await connect('evil.example.test:443'), /403 Forbidden/);
    const entries = fs.readFileSync(auditLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { host: string; allowed: boolean; reason?: string });
    assert.equal(entries.some((entry) => entry.host === 'localhost' && !entry.allowed && entry.reason === 'host is not allowed'), true);
    assert.equal(entries.some((entry) => entry.host === 'evil.example.test' && !entry.allowed), true);

    await assert.rejects(
      postJsonViaProxy({
        url: `http://localhost:${stub.port}/v1/chat/completions`,
        body: '{}',
        proxy: { host: '127.0.0.1', port: address.port },
        job: 'native-direct',
        allowedHosts: ['127.0.0.1'],
        allowedPorts: [stub.port],
        auditLog: directAudit,
      }),
      /egress denied/,
    );
    assert.equal(stub.requests.length, 0);
    const directEntries = fs.readFileSync(directAudit, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { host: string; allowed: boolean });
    assert.deepEqual(directEntries.map((entry) => [entry.host, entry.allowed]), [['localhost', false]]);

    const allowed = await postJsonViaProxy({
      url: `${stub.url}/v1/chat/completions`,
      body: '{}',
      proxy: { host: '127.0.0.1', port: address.port },
      job: 'native-direct',
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [stub.port],
      auditLog: directAudit,
    });
    assert.equal(allowed.status, 200);
    assert.equal(stub.requests.length, 1);
  } finally {
    await proxy?.close();
    await stub.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('models schema refuses literal secrets, bad headers, unknown keys and invalid policies fail-closed', () => {
  const expectInvalid = (mutate: (raw: Record<string, any>) => void, expected: RegExp): void => {
    const raw = structuredClone(loadBuiltinTokenMartProfile()) as Record<string, any>;
    mutate(raw);
    const result = validateTargetProfile(raw);
    assert.equal(result.ok, false, `expected invalid: ${expected}`);
    if (!result.ok) assert.match(result.errors.join('\n'), expected);
  };
  const validProvider = { driver: 'anthropic', api_key_env: 'QA_KEY_ANTHROPIC' };

  expectInvalid((raw) => {
    raw.models = { providers: { p1: { ...validProvider, api_key: 'sk-testvalue123456' } } };
  }, /unknown field "api_key"/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { driver: 'anthropic', api_key_env: 'sk-testvalue123456' } } };
  }, /QA_KEY_/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { driver: 'anthropic', api_key_env: 'api_key' } } };
  }, /QA_KEY_/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { driver: 'anthropic' } } };
  }, /api_key_env is required/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { driver: 'openai-compatible' } } };
  }, /base_url is required for driver openai-compatible/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { ...validProvider, base_url: 'http://api.example.test' } } };
  }, /http unless the host is loopback|https/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { ...validProvider, base_url: ['http:', '', 'user:pass@127.0.0.1:1'].join('//') } } };
  }, /username or password/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { ...validProvider, base_url: 'http://127.0.0.1:1/?q=1' } } };
  }, /query or fragment/);

  for (const header of ['Authorization', 'x-api-key', 'x-goog-api-key']) {
    expectInvalid((raw) => {
      raw.models = { providers: { p1: { ...validProvider, headers: { [header]: 'bearer-value' } } } };
    }, /header is forbidden/);
  }
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { ...validProvider, headers: { 'x-custom': 'sk-testvalue123456' } } } };
  }, /literal secret/);
  expectInvalid((raw) => {
    raw.models = { providers: { p1: { ...validProvider, headers: { 'x-custom': 'super-secret-literal-value' } } } };
  }, /literal secret/);

  expectInvalid((raw) => {
    raw.models = { roles: { 'not-a-role': { model: 'x' } } };
  }, /unknown role/);
  expectInvalid((raw) => {
    raw.models = { roles: { strategist: { max_retries: 2 } } };
  }, /unknown field "max_retries"/);
  expectInvalid((raw) => {
    raw.models = { roles: { strategist: { model_family: 'a', family: 'b' } } };
  }, /use either model_family or family/);
  expectInvalid((raw) => {
    raw.models = { prices: { 'm-1': { input: 5, output: 25 } } };
  }, /unknown field "input"/);
  expectInvalid((raw) => {
    raw.models = { prices: { 'm-1': { input_per_mtok: -1, output_per_mtok: 2 } } };
  }, /non-negative finite number/);
  expectInvalid((raw) => {
    raw.models = { policy: { auditor_family: 'waived' } };
  }, /waiver_reason/);
  expectInvalid((raw) => {
    raw.models = { policy: { auditor_family: 'waived', waiver_reason: 'short' } };
  }, /at least 10 characters/);
  expectInvalid((raw) => {
    raw.models = { policy: { auditor_family: 'waived', waiver_reason: '' } };
  }, /non-empty single-line|at least 10 characters/);
  expectInvalid((raw) => {
    raw.models = { policy: { cross_family_auditor: true } };
  }, /unknown field "cross_family_auditor"/);

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-yaml-')));
  try {
    const rawSecretEnv = rawProfileWithModels({
      providers: { local: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:11434', api_key_env: 'sk-testvalue123456' } },
    });
    const fileSecretEnv = path.join(dir, 'qa-project.yaml');
    fs.writeFileSync(fileSecretEnv, JSON.stringify(rawSecretEnv));
    assert.throws(() => loadTargetProfile(fileSecretEnv), /QA_KEY_/);

    const rawSecretHeader = rawProfileWithModels({
      providers: {
        local: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:11434', headers: { 'x-custom': 'sk-testvalue123456' } },
      },
    });
    const fileSecretHeader = path.join(dir, 'qa-project-headers.yaml');
    fs.writeFileSync(fileSecretHeader, JSON.stringify(rawSecretHeader));
    assert.throws(() => loadTargetProfile(fileSecretHeader), /literal secret/);

    const rawAuthHeader = rawProfileWithModels({
      providers: {
        local: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:11434', headers: { Authorization: 'Bearer anything' } },
      },
    });
    const fileAuthHeader = path.join(dir, 'qa-project-auth-header.yaml');
    fs.writeFileSync(fileAuthHeader, JSON.stringify(rawAuthHeader));
    assert.throws(() => loadTargetProfile(fileAuthHeader), /header is forbidden/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-family auditor invariant checks families and fallbacks unless a valid waiver is recorded', () => {
  const base = loadRolesManifest();
  const sameFamily = mergeProfileModels(base, profileWithModels({ roles: { auditor: { model_family: 'deepseek' } } }));
  assert.equal(sameFamily.ok, false);
  if (!sameFamily.ok) {
    assert.ok(sameFamily.errors.some((error) => /cross-model invariant violated/.test(error) && /model family "deepseek"/.test(error)));
  }
  const fallbackFamily = mergeProfileModels(
    base,
    profileWithModels({
      roles: {
        auditor: {
          fallback: { provider: 'opencode', model: 'opencode-go/other-auditor-model', model_family: 'deepseek' },
        },
      },
    }),
  );
  assert.equal(fallbackFamily.ok, false);
  if (!fallbackFamily.ok) {
    assert.ok(
      fallbackFamily.errors.some((error) => /auditor fallback/.test(error) && /model family "deepseek"/.test(error)),
      fallbackFamily.errors.join('\n'),
    );
  }
  const fallbackModelId = mergeProfileModels(
    base,
    profileWithModels({
      roles: {
        auditor: {
          fallback: { provider: 'opencode', model: base.roles['analyst'].model, model_family: 'some-other-family' },
        },
      },
    }),
  );
  assert.equal(fallbackModelId.ok, false);
  if (!fallbackModelId.ok) {
    assert.ok(
      fallbackModelId.errors.some((error) => /auditor fallback/.test(error) && /must use a different model/.test(error)),
      fallbackModelId.errors.join('\n'),
    );
  }
  const fixture = makeNativeWorkspace('v2-native-crossfamily-');
  try {
    const rawShort = rawProfileWithModels({ policy: { auditor_family: 'waived', waiver_reason: 'short' } });
    assert.equal(validateTargetProfile(rawShort).ok, false);
    const rawEmpty = rawProfileWithModels({ policy: { auditor_family: 'waived', waiver_reason: '' } });
    assert.equal(validateTargetProfile(rawEmpty).ok, false);
    const rawMissing = rawProfileWithModels({ policy: { auditor_family: 'waived' } });
    assert.equal(validateTargetProfile(rawMissing).ok, false);
  } finally {
    fixture.cleanup();
  }
});

test('mergeProfileModels requires api-capped prices and private self-hosted base_urls', () => {
  const base = loadRolesManifest();
  const missingPrice = mergeProfileModels(
    base,
    profileWithModels({
      providers: { priced: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:11434', billing: 'api-capped' } },
      roles: { strategist: { provider: 'priced', model: 'no-price-model', model_family: 'test-price', billing: 'api-capped', usd_cap: 2 } },
    }),
  );
  assert.equal(missingPrice.ok, false);
  if (!missingPrice.ok) {
    assert.ok(missingPrice.errors.some((error) => /requires a price table entry for model "no-price-model"/.test(error)));
  }
  const missingCap = mergeProfileModels(
    base,
    profileWithModels({
      providers: { priced: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:11434' } },
      roles: { strategist: { provider: 'priced', model: 'priced-model', model_family: 'test-price', billing: 'api-capped' } },
      prices: { 'priced-model': { input_per_mtok: 1, output_per_mtok: 2 } },
    }),
  );
  assert.equal(missingCap.ok, false);
  if (!missingCap.ok) {
    assert.ok(missingCap.errors.some((error) => /api-capped roles require a positive finite usd_cap/.test(error)));
  }
  const publicHost = mergeProfileModels(
    base,
    profileWithModels({
      providers: { local: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:11434' } },
      roles: {
        strategist: { provider: 'local', model: 'self-hosted-model', model_family: 'test-local', billing: 'self-hosted' },
      },
    }),
  );
  if ('errors' in publicHost) throw new Error(publicHost.errors.join('\n'));
  assert.equal(publicHost.manifest.roles['strategist'].billing, 'self-hosted');
  const publicUrl = ['https:', '', 'api.example.test'].join('//');
  const nonPrivate = mergeProfileModels(
    base,
    profileWithModels({
      providers: { remote: { driver: 'openai-compatible', base_url: publicUrl, api_key_env: 'QA_KEY_REMOTE' } },
      roles: {
        strategist: { provider: 'remote', model: 'self-hosted-model', model_family: 'test-remote', billing: 'self-hosted' },
      },
    }),
  );
  assert.equal(nonPrivate.ok, false);
  if (!nonPrivate.ok) {
    assert.ok(nonPrivate.errors.some((error) => /self-hosted role requires a loopback or RFC1918 private base_url/.test(error)));
  }
  const privateBaseUrl = ['https:', '', '192.168.10.20:8443'].join('//');
  const rfc1918 = mergeProfileModels(
    base,
    profileWithModels({
      providers: { lan: { driver: 'openai-compatible', base_url: privateBaseUrl, api_key_env: 'QA_KEY_LAN' } },
      roles: {
        strategist: { provider: 'lan', model: 'self-hosted-model', model_family: 'test-lan', billing: 'self-hosted' },
      },
    }),
  );
  assert.equal(rfc1918.ok, true, 'errors' in rfc1918 ? rfc1918.errors.join('\n') : '');
});

test('same-family auditor is refused before any model spend, and a valid waiver is printed in run-report.md', async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-waiver-')));
  const ws = path.join(parent, 'workspace');
  try {
    initWorkspace('baseline-clean', ws);
    const refusedProfile = profileWithModels({ roles: { auditor: { model_family: 'deepseek' } } });
    const calls: JobRequest[] = [];
    const refusingFake = new FakeAdapter((req) => {
      calls.push(req);
      return { status: 'ok', parsed: {}, usage: EMPTY_USAGE('fake'), toolTrace: [], denials: [], provider: req.provider, model: req.model };
    });
    await assert.rejects(
      runPipeline({
        workspaceDir: ws,
        adapters: { opencode: refusingFake, fake: refusingFake },
        profile: refusedProfile,
        autoAcceptStrategy: true,
        suiteExecutor: cleanSuite,
      }),
      /invalid profile models[\s\S]*cross-model invariant/,
    );
    assert.equal(calls.length, 0, 'no adapter call may happen before the cross-family refusal');

    const waiverReason = 'Owner-approved exception: the auditor stays on the deepseek family for this benchmark run.';
    const waivedProfile = profileWithModels({
      roles: { auditor: { model_family: 'deepseek' } },
      policy: { auditor_family: 'waived', waiver_reason: waiverReason },
    });
    const fake = new FakeAdapter(fakeNonNativeHandler(ws));
    const result = await runPipeline({
      workspaceDir: ws,
      adapters: { opencode: fake, fake },
      profile: waivedProfile,
      autoAcceptStrategy: true,
      suiteExecutor: cleanSuite,
      requireSchemaV2: false,
    });
    assert.equal(result.status, 'completed', result.message);
    const report = buildRunReport(ws);
    assert.equal(report.auditorWaiver?.reason, waiverReason);
    const markdown = fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8');
    assert.ok(markdown.includes('Auditor family waiver'));
    assert.ok(markdown.includes(waiverReason));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('QA_KEY_* and *_API_KEY are stripped from every sandboxed tool worker environment', async () => {
  const dirty: NodeJS.ProcessEnv = {
    QA_KEY_STRATEGIST: 'test-strategist-secret',
    QA_KEY_ANALYST: 'test-analyst-secret',
    OPENAI_API_KEY: 'test-openai-api-key',
    CUSTOM_VENDOR_API_KEY: 'test-custom-api-key',
    KEEP_ME: 'yes',
  };
  const clean = cleanSubscriptionEnv(dirty, { QA_KEY_EXTRA: 'test-extra-secret', EXTRA_API_KEY: 'test-extra-api' });
  assert.equal(clean.QA_KEY_STRATEGIST, undefined);
  assert.equal(clean.QA_KEY_ANALYST, undefined);
  assert.equal(clean.QA_KEY_EXTRA, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.CUSTOM_VENDOR_API_KEY, undefined);
  assert.equal(clean.EXTRA_API_KEY, undefined);
  assert.equal(clean.KEEP_ME, 'yes');

  const fixture = makeNativeWorkspace('v2-native-env-');
  const cleanupEnv = setEnv({
    QA_KEY_STRATEGIST: 'test-orchestrator-strategist-key',
  });
  const stub = await startStub((_req, index) => {
    if (index === 0) {
      return {
        body: {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read_file', arguments: JSON.stringify({ path: 'inputs/statement-inventory.json' }) },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        },
      };
    }
    return {
      body: {
        choices: [{ message: { role: 'assistant', content: JSON.stringify(strategyOutput()) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    };
  });
  try {
    // A worker spawned directly with a QA_KEY_* variable refuses to start.
    const workerScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'adapters', 'native-tool-worker.ts');
    const leaked = spawnSync(process.execPath, [workerScript], {
      env: { ...process.env, QA_KEY_STRATEGIST: 'test-leaked-key' },
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(leaked.status, 1, leaked.stderr);
    assert.match(leaked.stderr, /API key environment variables present/);

    // The real adapter path spawns the worker with the cleaned environment, so
    // the handshake succeeds and the tool call is relayed.
    const profile = profileWithModels({
      providers: {
        strat_compat: {
          driver: 'openai-compatible',
          base_url: stub.url,
          billing: 'api-capped',
        },
      },
      roles: {
        strategist: {
          provider: 'strat_compat',
          model: 'local-strategist',
          model_family: 'test-env-family',
          billing: 'api-capped',
          usd_cap: 1,
        },
      },
      prices: { 'local-strategist': { input_per_mtok: 1, output_per_mtok: 2 } },
    });
    const merged = mergeProfileModels(loadRolesManifest(), profile);
    if ('errors' in merged) throw new Error(merged.errors.join('\n'));
    const role = merged.manifest.roles['strategist'];
    const res = await runNativeJob({
      jobId: 'env-job',
      role,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/strategy.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: role.provider,
      model: role.model,
      providerConfig: merged.providers['strat_compat'],
      modelPrice: priceForModel(merged.prices, role.model),
    });
    assert.equal(res.status, 'ok', res.error);
    assert.ok(stub.requests.length >= 2);
  } finally {
    cleanupEnv();
    await stub.close();
    fixture.cleanup();
  }
});

test('role A resolves and presents only its own QA_KEY_* and cannot read role B key', async () => {
  const fixture = makeNativeWorkspace('v2-native-keys-');
  const stratKey = 'test-role-a-anthropic-key';
  const analystKey = 'test-role-b-compat-key';
  const cleanupEnv = setEnv({
    QA_KEY_ROLE_A: stratKey,
    QA_KEY_ROLE_B: analystKey,
  });
  const stratStub = await startStub((_req, index) => {
    if (index === 0) {
      return {
        body: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_0',
              name: 'read_file',
              input: { path: 'inputs/statement-inventory.json' },
            },
          ],
          usage: { input_tokens: 100, output_tokens: 20 },
          stop_reason: 'tool_use',
        },
      };
    }
    return {
      body: {
        content: [{ type: 'text', text: JSON.stringify(strategyOutput()) }],
        usage: { input_tokens: 100, output_tokens: 20 },
        stop_reason: 'end_turn',
      },
    };
  });
  const analystStub = await startStub((_req, index) => {
    if (index === 0) {
      return {
        body: {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read_file', arguments: JSON.stringify({ path: 'inputs/docs/prd.md' }) },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        },
      };
    }
    return {
      body: {
        choices: [{ message: { role: 'assistant', content: JSON.stringify(authCasesOutput()) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      },
    };
  });
  try {
    const profile = profileWithModels({
      providers: {
        role_a: {
          driver: 'anthropic',
          base_url: stratStub.url,
          api_key_env: 'QA_KEY_ROLE_A',
          billing: 'api-capped',
        },
        role_b: {
          driver: 'openai-compatible',
          base_url: analystStub.url,
          api_key_env: 'QA_KEY_ROLE_B',
          billing: 'self-hosted',
        },
      },
      roles: {
        strategist: {
          provider: 'role_a',
          model: 'claude-role-a',
          model_family: 'test-role-a',
          billing: 'api-capped',
          usd_cap: 1,
        },
        analyst: {
          provider: 'role_b',
          model: 'local-role-b',
          model_family: 'test-role-b',
          billing: 'self-hosted',
        },
      },
      prices: { 'claude-role-a': { input_per_mtok: 1, output_per_mtok: 2 } },
    });
    const merged = mergeProfileModels(loadRolesManifest(), profile);
    if ('errors' in merged) throw new Error(merged.errors.join('\n'));
    const providerA = merged.providers['role_a'];
    const providerB = merged.providers['role_b'];
    assert.equal(providerA.resolveApiKey?.(), stratKey);
    assert.equal(providerB.resolveApiKey?.(), analystKey);
    assert.notEqual(providerA.resolveApiKey?.(), providerB.resolveApiKey?.());
    const serialized = JSON.stringify(merged.providers);
    assert.equal(serialized.includes(stratKey), false);
    assert.equal(serialized.includes(analystKey), false);
    assert.equal('apiKey' in providerA, false);

    const stratRole = merged.manifest.roles['strategist'];
    const stratRes = await runNativeJob({
      jobId: 'key-role-a',
      role: stratRole,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/strategy.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: stratRole.provider,
      model: stratRole.model,
      providerConfig: providerA,
      modelPrice: priceForModel(merged.prices, stratRole.model),
    });
    assert.equal(stratRes.status, 'ok', stratRes.error);
    assert.ok(stratStub.requests.every((request) => request.headers['x-api-key'] === stratKey));
    assert.ok(stratStub.requests.every((request) => request.headers['x-api-key'] !== analystKey));

    const analystRole = merged.manifest.roles['analyst'];
    const analystRes = await runNativeJob({
      jobId: 'key-role-b',
      role: analystRole,
      area: 'auth',
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/cases/auth.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: analystRole.provider,
      model: analystRole.model,
      providerConfig: providerB,
      modelPrice: priceForModel(merged.prices, analystRole.model),
    });
    assert.equal(analystRes.status, 'ok', analystRes.error);
    assert.ok(analystStub.requests.every((request) => request.headers.authorization === `Bearer ${analystKey}`));
    assert.ok(analystStub.requests.every((request) => request.headers.authorization !== `Bearer ${stratKey}`));
  } finally {
    cleanupEnv();
    await stratStub.close();
    await analystStub.close();
    fixture.cleanup();
  }
});

test('an echoed API key is scrubbed from rawOutput, error, toolTrace and the attempt archive', async () => {
  const fixture = makeNativeWorkspace('v2-native-scrub-');
  const apiKey = 'test-echo-secret-key-987654';
  const cleanupEnv = setEnv({ QA_KEY_ECHO: apiKey });
  const echoStub = await startStub((_req, index) => {
    if (index === 0) {
      return {
        body: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_0',
              name: 'read_file',
              input: { path: `inputs/docs/${apiKey}.md` },
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: 'tool_use',
        },
      };
    }
    return {
      body: {
        content: [
          {
            type: 'text',
            text: `Key echo: ${apiKey}\n\`\`\`json\n${JSON.stringify(strategyOutput())}\n\`\`\``,
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'end_turn',
      },
    };
  });
  const errorStub = await startStub((req) => ({
    status: 500,
    body: { error: { message: `upstream rejected key ${String(req.headers['x-api-key'] ?? '')}` } },
  }));
  try {
    const makeProfileFor = (baseUrl: string) =>
      profileWithModels({
        providers: {
          echo_provider: {
            driver: 'anthropic',
            base_url: baseUrl,
            api_key_env: 'QA_KEY_ECHO',
            billing: 'api-capped',
          },
        },
        roles: {
          strategist: {
            provider: 'echo_provider',
            model: 'claude-echo-test',
            model_family: 'test-echo-family',
            billing: 'api-capped',
            usd_cap: 1,
          },
        },
        prices: { 'claude-echo-test': { input_per_mtok: 1, output_per_mtok: 2 } },
      });
    const merged = mergeProfileModels(loadRolesManifest(), makeProfileFor(echoStub.url));
    if ('errors' in merged) throw new Error(merged.errors.join('\n'));
    const role = merged.manifest.roles['strategist'];
    const req: JobRequest = {
      jobId: 'scrub-job',
      role,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/strategy.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: role.provider,
      model: role.model,
      providerConfig: merged.providers['echo_provider'],
      modelPrice: priceForModel(merged.prices, role.model),
    };
    const res = await runNativeJob(req);
    assert.equal(res.status, 'ok', res.error);
    assert.equal(res.rawOutput?.includes(apiKey), false);
    assert.ok(res.rawOutput?.includes('[REDACTED_API_KEY]'));
    assert.equal(JSON.stringify(res.toolTrace).includes(apiKey), false);
    assert.ok(res.toolTrace.some((entry) => entry.input.includes('[REDACTED_API_KEY]')));

    const archivedDir = archiveAttempt({
      req,
      res,
      gateErrors: [],
      outcome: 'done',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    const archivedFiles = walk(archivedDir);
    for (const file of archivedFiles) {
      assert.equal(fs.readFileSync(file, 'utf8').includes(apiKey), false, `key leaked into ${file}`);
    }
    assert.ok(fs.readFileSync(path.join(archivedDir, 'raw-output.txt'), 'utf8').includes('[REDACTED_API_KEY]'));
    assert.ok(fs.readFileSync(path.join(archivedDir, 'tool-trace.json'), 'utf8').includes('[REDACTED_API_KEY]'));

    const errorMerged = mergeProfileModels(loadRolesManifest(), makeProfileFor(errorStub.url));
    if ('errors' in errorMerged) throw new Error(errorMerged.errors.join('\n'));
    const errorRes = await runNativeJob({
      ...req,
      jobId: 'scrub-error-job',
      providerConfig: errorMerged.providers['echo_provider'],
      modelPrice: priceForModel(errorMerged.prices, role.model),
    });
    assert.equal(errorRes.status, 'error');
    assert.equal((errorRes.error ?? '').includes(apiKey), false);
    assert.ok((errorRes.error ?? '').includes('[REDACTED_API_KEY]'));
  } finally {
    cleanupEnv();
    await echoStub.close();
    await errorStub.close();
    fixture.cleanup();
  }
});

test('sandboxed tool worker refuses read_file outside reads and write_file outside writes/protected files', async () => {
  const fixture = makeNativeWorkspace('v2-native-scope-');
  const cleanupEnv = setEnv({ QA_KEY_SCOPE: 'test-key-scope' });
  const readStub = await startStub((_req, index) => {
    if (index === 0) {
      return {
        body: {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_0',
                    type: 'function',
                    function: { name: 'read_file', arguments: JSON.stringify({ path: 'inputs/secret.txt' }) },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        },
      };
    }
    return {
      body: {
        choices: [{ message: { role: 'assistant', content: JSON.stringify(strategyOutput()) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    };
  });
  const writeStub = await startStub((_req, index) => {
    if (index === 0) {
      return {
        body: {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_0',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'e2e/web/allowed-test.ts', content: '// allowed write\n' }),
                    },
                  },
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'work/outside-write.json', content: '{"hacked":true}\n' }),
                    },
                  },
                  {
                    id: 'call_2',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'e2e/web/support.ts', content: '// hacked harness\n' }),
                    },
                  },
                  {
                    id: 'call_3',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({
                        path: 'work/automation/api-auth.json',
                        content: JSON.stringify({ kind: 'api', area: 'auth', specs: [] }) + '\n',
                      }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        },
      };
    }
    return {
      body: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({ kind: 'api', area: 'auth', specs: [] }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    };
  });
  try {
    const readProfile = profileWithModels({
      providers: {
        scope_read_provider: {
          driver: 'openai-compatible',
          base_url: readStub.url,
          billing: 'api-capped',
        },
      },
      roles: {
        strategist: {
          provider: 'scope_read_provider',
          model: 'local-scope',
          model_family: 'test-scope-family',
          billing: 'api-capped',
          usd_cap: 1,
        },
      },
      prices: { 'local-scope': { input_per_mtok: 1, output_per_mtok: 2 } },
    });
    const readMerged = mergeProfileModels(loadRolesManifest(), readProfile);
    if ('errors' in readMerged) throw new Error(readMerged.errors.join('\n'));
    const readRole = readMerged.manifest.roles['strategist'];
    const readRes = await runNativeJob({
      jobId: 'scope-read-job',
      role: readRole,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/strategy.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: readRole.provider,
      model: readRole.model,
      providerConfig: readMerged.providers['scope_read_provider'],
      modelPrice: priceForModel(readMerged.prices, readRole.model),
    });
    assert.equal(readRes.status, 'ok', readRes.error);
    assert.ok(readRes.denials.some((entry) => /outside the role's declared reads scope/.test(entry)), readRes.denials.join('\n'));
    assert.equal(JSON.stringify(readRes.denials).includes('OUTSIDE-READS-SCOPE-MARKER'), false);
    assert.equal(readStub.requests[1].body.includes('OUTSIDE-READS-SCOPE-MARKER'), false);
    assert.equal(readStub.requests[1].body.includes('outside the role'), true);

    const writeProfile = profileWithModels({
      providers: {
        scope_write_provider: {
          driver: 'openai-compatible',
          base_url: writeStub.url,
          billing: 'self-hosted',
        },
      },
      roles: {
        'automation-api': {
          provider: 'scope_write_provider',
          model: 'local-writer',
          model_family: 'test-writer-family',
        },
      },
    });
    const writeMerged = mergeProfileModels(loadRolesManifest(), writeProfile);
    if ('errors' in writeMerged) throw new Error(writeMerged.errors.join('\n'));
    const writeRole = writeMerged.manifest.roles['automation-api'];
    const beforeSupport = fs.readFileSync(path.join(fixture.ws, 'e2e/web/support.ts'), 'utf8');
    const writeRes = await runNativeJob({
      jobId: 'scope-write-job',
      role: writeRole,
      area: 'auth',
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/automation/api-auth.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: writeRole.provider,
      model: writeRole.model,
      providerConfig: writeMerged.providers['scope_write_provider'],
      modelPrice: undefined,
    });
    assert.equal(writeRes.status, 'ok', writeRes.error);
    assert.equal(fs.readFileSync(path.join(fixture.ws, 'e2e/web/allowed-test.ts'), 'utf8'), '// allowed write\n');
    assert.equal(fs.existsSync(path.join(fixture.ws, 'work/outside-write.json')), false);
    assert.equal(fs.readFileSync(path.join(fixture.ws, 'work/outside-write-marker.json'), 'utf8'), '{"untouched":true}\n');
    assert.equal(fs.readFileSync(path.join(fixture.ws, 'e2e/web/support.ts'), 'utf8'), beforeSupport);
    assert.ok(writeRes.denials.some((entry) => /outside the role's declared writes scope/.test(entry)), writeRes.denials.join('\n'));
    assert.ok(writeRes.denials.some((entry) => /protected harness file/.test(entry)), writeRes.denials.join('\n'));
    assert.equal(writeRes.toolTrace.filter((entry) => entry.tool === 'write').length, 4);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.ws, 'work/automation/api-auth.json'), 'utf8')), {
      kind: 'api',
      area: 'auth',
      specs: [],
    });
  } finally {
    cleanupEnv();
    await readStub.close();
    await writeStub.close();
    fixture.cleanup();
  }
});

test('the kernel jail denies out-of-scope workspace reads and writes for the tool worker contract', async (t) => {
  let backend;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    t.skip(`sandbox backend unavailable: ${(error as Error).message}`);
    return;
  }
  const fixture = makeNativeWorkspace('v2-native-kernel-');
  const jobTmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-kernel-tmp-')));
  try {
    const homeDir = path.join(jobTmpDir, 'worker-home');
    fs.mkdirSync(homeDir, { recursive: true });
    const jail = {
      kind: 'agent' as const,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      jobTmpDir,
      opencodeHomeDir: homeDir,
      allowNodeModulesAndPlaywright: false,
      readSubpaths: [path.join(fixture.ws, 'inputs/docs')],
      readLiterals: [path.join(fixture.ws, 'inputs/statement-inventory.json')],
      writeSubpaths: [],
      writeLiterals: [],
      networkMode: 'none' as const,
      cwd: fixture.ws,
    };
    const script = [
      'const fs = require("node:fs");',
      'const out = {};',
      'try { out.allowed = fs.readFileSync("inputs/docs/prd.md", "utf8").includes("PRD"); } catch (e) { out.allowedError = e.code || e.message; }',
      'try { fs.readFileSync("inputs/secret.txt"); out.read = "ALLOWED"; } catch (e) { out.read = e.code || e.message; }',
      'try { fs.writeFileSync("work/kernel-write.txt", "x"); out.write = "ALLOWED"; } catch (e) { out.write = e.code || e.message; }',
      'console.log(JSON.stringify(out));',
    ].join('\n');
    const env = cleanSubscriptionEnv(process.env, {
      TMPDIR: jobTmpDir,
      TEMP: jobTmpDir,
      TMP: jobTmpDir,
      HOME: jobTmpDir,
    });
    const res = await runSandboxedCommand(backend, jail, process.execPath, ['-e', script], env, { timeoutMs: 20_000 });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim()) as { allowed?: boolean; allowedError?: string; read: string; write: string };
    assert.equal(parsed.allowed, true, parsed.allowedError);
    assert.match(parsed.read, /EPERM|EACCES|ENOENT/);
    assert.match(parsed.write, /EPERM|EACCES|EROFS|ENOENT/);
    assert.equal(fs.existsSync(path.join(fixture.ws, 'work/kernel-write.txt')), false);
  } finally {
    fixture.cleanup();
    fs.rmSync(jobTmpDir, { recursive: true, force: true });
  }
});

test('3-role x 3-provider pipeline runs on anthropic, openai-compatible and openai and reports per-role providers/models/costs', async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-pipeline-')));
  const ws = path.join(parent, 'workspace');
  const cleanupEnv = setEnv({
    QA_KEY_PIPE_STRAT: 'test-pipeline-strategist-key',
    QA_KEY_PIPE_ANALYST: 'test-pipeline-analyst-key',
    QA_KEY_PIPE_AUDITOR: 'test-pipeline-auditor-key',
  });
  const stubs: Stub[] = [];
  try {
    initWorkspace('baseline-clean', ws);
    const stratStub = await startStub((_req, index) => {
      if (index === 0) {
        const tools = toolTurnMessages('strategist');
        return {
          body: {
            content: tools.map((tool, i) => ({
              type: 'tool_use',
              id: `toolu_${i}`,
              name: tool.name,
              input: tool.arguments,
            })),
            usage: { input_tokens: 600, output_tokens: 150 },
            stop_reason: 'tool_use',
          },
        };
      }
      return {
        body: {
          content: [
            {
              type: 'text',
              text: `\`\`\`json\n${JSON.stringify(strategyOutput(activeTicketKeys(ws)))}\n\`\`\``,
            },
          ],
          usage: { input_tokens: 400, output_tokens: 350 },
          stop_reason: 'end_turn',
        },
      };
    });
    const analystStub = await startStub((_req, index) => {
      if (index === 0) {
        return {
          body: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_0',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'inputs/docs/prd.md' }) },
                    },
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'validate_output', arguments: '{}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 800, completion_tokens: 200 },
          },
        };
      }
      return {
        body: {
          choices: [
            {
              message: { role: 'assistant', content: JSON.stringify(authCasesOutput()) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 800, completion_tokens: 200 },
        },
      };
    });
    const auditorStub = await startStub((_req, index) => {
      const auditorUsage = { prompt_tokens: 300, completion_tokens: 150, prompt_tokens_details: { cached_tokens: 50 } };
      if (index === 0) {
        return {
          body: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_0',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'work/cases/auth.json' }) },
                    },
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'validate_output', arguments: '{}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: auditorUsage,
          },
        };
      }
      return {
        body: {
          choices: [
            {
              message: { role: 'assistant', content: JSON.stringify(auditOutput()) },
              finish_reason: 'stop',
            },
          ],
          usage: auditorUsage,
        },
      };
    });
    stubs.push(stratStub, analystStub, auditorStub);
    const profile = profileWithModels({
      providers: {
        pipe_strat: {
          driver: 'anthropic',
          base_url: stratStub.url,
          api_key_env: 'QA_KEY_PIPE_STRAT',
          billing: 'api-capped',
        },
        pipe_analyst: {
          driver: 'openai-compatible',
          base_url: analystStub.url,
          api_key_env: 'QA_KEY_PIPE_ANALYST',
          billing: 'self-hosted',
        },
        pipe_auditor: {
          driver: 'openai',
          base_url: auditorStub.url,
          api_key_env: 'QA_KEY_PIPE_AUDITOR',
          billing: 'api-capped',
        },
      },
      roles: {
        strategist: {
          provider: 'pipe_strat',
          model: 'claude-strategist-test',
          model_family: 'test-anthropic',
          billing: 'api-capped',
          usd_cap: 5,
        },
        analyst: {
          provider: 'pipe_analyst',
          model: 'local-analyst-test',
          model_family: 'test-local',
          billing: 'self-hosted',
        },
        auditor: {
          provider: 'pipe_auditor',
          model: 'gpt-auditor-test',
          model_family: 'test-openai',
          billing: 'api-capped',
          usd_cap: 5,
        },
      },
      prices: {
        'claude-strategist-test': { input_per_mtok: 3, output_per_mtok: 15 },
        'gpt-auditor-test': { input_per_mtok: 2.5, output_per_mtok: 10, cache_read_per_mtok: 0.25 },
      },
    });
    const fake = new FakeAdapter(fakeNonNativeHandler(ws));
    const result = await runPipeline({
      workspaceDir: ws,
      adapters: { opencode: fake, fake },
      profile,
      autoAcceptStrategy: true,
      suiteExecutor: cleanSuite,
      requireSchemaV2: false,
    });
    assert.equal(result.status, 'completed', result.message);
    assert.equal(result.state.jobs['strategist']?.provider, 'pipe_strat');
    assert.equal(result.state.jobs['analyst:auth']?.provider, 'pipe_analyst');
    assert.equal(result.state.jobs['auditor:auth']?.provider, 'pipe_auditor');
    assert.equal(stratStub.requests.length, 2);
    assert.equal(analystStub.requests.length, 2);
    assert.equal(auditorStub.requests.length, 2);
    assert.equal(stratStub.requests[0].headers['x-api-key'], 'test-pipeline-strategist-key');
    assert.equal(analystStub.requests[0].headers.authorization, 'Bearer test-pipeline-analyst-key');
    assert.equal(auditorStub.requests[0].headers.authorization, 'Bearer test-pipeline-auditor-key');
    assert.equal(stratStub.requests[0].url, '/v1/messages');
    assert.equal(analystStub.requests[0].url, '/v1/chat/completions');
    assert.equal(auditorStub.requests[0].url, '/v1/chat/completions');

    const report = buildRunReport(ws);
    const byJob = (jobId: string) => report.jobs.find((job) => job.jobId === jobId);
    const stratJob = byJob('strategist');
    const analystJob = byJob('analyst:auth');
    const auditorJob = byJob('auditor:auth');
    assert.ok(stratJob && analystJob && auditorJob);
    assert.deepEqual(
      [stratJob.provider, stratJob.model, stratJob.family, stratJob.billing, stratJob.costUsd],
      ['pipe_strat', 'claude-strategist-test', 'test-anthropic', 'api-capped', 0.0105],
    );
    assert.deepEqual(
      [analystJob.provider, analystJob.model, analystJob.family, analystJob.billing, analystJob.costUsd],
      ['pipe_analyst', 'local-analyst-test', 'test-local', 'self-hosted', 0],
    );
    assert.deepEqual(
      [auditorJob.provider, auditorJob.model, auditorJob.family, auditorJob.billing, auditorJob.costUsd],
      // Two turns of 250 uncached + 50 cached input and 150 output tokens.
      ['pipe_auditor', 'gpt-auditor-test', 'test-openai', 'api-capped', 0.004275],
    );
    assert.equal(report.providers.multiProvider, true);
    const roleRow = (role: string) => report.providers.byRole.find((row) => row.role === role);
    assert.deepEqual(
      ['strategist', 'analyst', 'auditor'].map((role) => {
        const row = roleRow(role);
        assert.ok(row, role);
        return [row.role, row.provider, row.model, row.family, row.billing];
      }),
      [
        ['strategist', 'pipe_strat', 'claude-strategist-test', 'test-anthropic', 'api-capped'],
        ['analyst', 'pipe_analyst', 'local-analyst-test', 'test-local', 'self-hosted'],
        ['auditor', 'pipe_auditor', 'gpt-auditor-test', 'test-openai', 'api-capped'],
      ],
    );
    const markdown = fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8');
    assert.ok(markdown.includes('## Per-role provider and cost breakdown'));
    for (const needle of [
      '| strategist | pipe_strat | claude-strategist-test | test-anthropic | api-capped | 1 | 0.0105 |',
      '| analyst | pipe_analyst | local-analyst-test | test-local | self-hosted | 1 | 0.0000 |',
      '| auditor | pipe_auditor | gpt-auditor-test | test-openai | api-capped | 1 | 0.0043 |',
    ]) {
      assert.ok(markdown.includes(needle), markdown);
    }
    const egressEntries = fs
      .readFileSync(path.join(controlDirFor(ws), 'egress.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { host: string; allowed: boolean });
    assert.ok(egressEntries.length > 0);
    assert.ok(egressEntries.every((entry) => entry.host === '127.0.0.1' && entry.allowed === true));
    const brokerAudit = fs.readFileSync(path.join(controlDirFor(ws), 'broker-audit.jsonl'), 'utf8');
    assert.match(brokerAudit, /"tool":"validate_output"/);
  } finally {
    cleanupEnv();
    await Promise.all(stubs.map((stub) => stub.close()));
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('switching a role provider or model reopens only that job while unchanged jobs remain cached', async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-checkpoint-')));
  const ws = path.join(parent, 'workspace');
  try {
    initWorkspace('baseline-clean', ws);
    const run = async (profile?: TargetProfile) => {
      const fake = new FakeAdapter(fakeNonNativeHandler(ws));
      const result = await runPipeline({
        workspaceDir: ws,
        adapters: { opencode: fake, fake },
        ...(profile ? { profile } : {}),
        autoAcceptStrategy: true,
        suiteExecutor: cleanSuite,
        requireSchemaV2: false,
      });
      assert.equal(result.status, 'completed', result.message);
      return { result, fake };
    };
    const first = await run();
    for (const jobId of ['strategist', 'analyst:auth', 'automation-api:auth', 'auditor:auth']) {
      assert.equal(first.result.state.jobs[jobId]?.status, 'done', jobId);
      assert.equal(first.result.state.jobs[jobId]?.attempts, 1, jobId);
    }

    const profileStrategist = profileWithModels({
      roles: {
        strategist: { provider: 'opencode', model: 'opencode-go/strategist-v2', model_family: 'deepseek' },
      },
    });
    const second = await run(profileStrategist);
    assert.equal(second.fake.calls.filter((call) => call.role.id === 'strategist').length, 1);
    assert.equal(second.fake.calls.filter((call) => call.role.id === 'analyst').length, 0);
    assert.equal(second.fake.calls.filter((call) => call.role.id === 'auditor').length, 0);
    assert.equal(second.fake.calls.filter((call) => call.role.id === 'automation-api').length, 0);
    assert.equal(second.result.state.jobs['strategist']?.reopenCount, 1);
    assert.equal(second.result.state.jobs['strategist']?.lastReopenReason, 'input-hash');
    assert.equal(second.result.state.jobs['strategist']?.attempts, 1);
    for (const jobId of ['analyst:auth', 'automation-api:auth', 'auditor:auth']) {
      assert.equal(second.result.state.jobs[jobId]?.reopenCount ?? 0, 0, jobId);
      assert.equal(second.result.state.jobs[jobId]?.attempts, 1, jobId);
      assert.equal(second.result.state.jobs[jobId]?.status, 'done', jobId);
    }

    const profileAnalyst = profileWithModels({
      roles: {
        strategist: { provider: 'opencode', model: 'opencode-go/strategist-v2', model_family: 'deepseek' },
        analyst: { provider: 'fake', model: 'fake-analyst-v2', model_family: 'deepseek' },
      },
    });
    const third = await run(profileAnalyst);
    assert.equal(third.fake.calls.filter((call) => call.role.id === 'analyst').length, 1);
    assert.equal(third.fake.calls.filter((call) => call.role.id === 'strategist').length, 0);
    assert.equal(third.fake.calls.filter((call) => call.role.id === 'auditor').length, 0);
    assert.equal(third.fake.calls.filter((call) => call.role.id === 'automation-api').length, 0);
    assert.equal(third.result.state.jobs['strategist']?.reopenCount, 1);
    assert.equal(third.result.state.jobs['strategist']?.attempts, 1);
    assert.equal(third.result.state.jobs['analyst:auth']?.reopenCount, 1);
    assert.equal(third.result.state.jobs['analyst:auth']?.lastReopenReason, 'input-hash');
    assert.equal(third.result.state.jobs['analyst:auth']?.attempts, 1);
    for (const jobId of ['automation-api:auth', 'auditor:auth']) {
      assert.equal(third.result.state.jobs[jobId]?.reopenCount ?? 0, 0, jobId);
      assert.equal(third.result.state.jobs[jobId]?.attempts, 1, jobId);
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
