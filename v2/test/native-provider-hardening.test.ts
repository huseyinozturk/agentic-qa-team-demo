// Regression tests for the Stage 1 review of the native multi-provider engine
// ("brain outside, hands inside"). Every provider call goes to a loopback stub
// or a local TLS server: no test reaches a paid API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';
import { loadBuiltinTokenMartProfile, validateTargetProfile, type TargetProfile } from '../profile.ts';
import { loadRolesManifest, mergeProfileModels, priceForModel } from '../roles.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  createEgressProxy,
  geminiDriver,
  nativeTraceEntry,
  normalizeRequestHeaders,
  openAICompatibleDriver,
  openAIDriver,
  postJsonViaProxy,
  postProviderJson,
  providerAllowedHosts,
  runNativeJob,
  startSandboxedToolWorker,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';
import { selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { buildRunReport } from '../report.ts';

// ------------------------------------------------------------------ helpers

type StubRequest = { url: string; headers: http.IncomingHttpHeaders; rawHeaders: string[]; body: string };
type Stub = { url: string; requests: StubRequest[]; close: () => Promise<void> };

async function startStub(handler: (req: StubRequest, index: number) => unknown): Promise<Stub> {
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const entry: StubRequest = {
        url: req.url ?? '',
        headers: req.headers,
        rawHeaders: req.rawHeaders,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(entry);
      const body = handler(entry, requests.length - 1);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as net.AddressInfo;
  return {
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

type Fixture = { ws: string; ctrl: string; cleanup: () => void };

function makeWorkspace(prefix: string): Fixture {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const ws = path.join(base, 'workspace');
  const ctrl = path.join(base, 'control');
  for (const dir of ['inputs/docs', 'inputs/tracker', 'work/cases', 'work/automation', 'e2e/web', 'app-facts']) {
    fs.mkdirSync(path.join(ws, dir), { recursive: true });
  }
  fs.mkdirSync(ctrl, { recursive: true });
  fs.writeFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), JSON.stringify({ statements: [] }) + '\n');
  fs.writeFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), JSON.stringify({ tickets: [], active_sprints: [] }) + '\n');
  fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), '# PRD\nThe cart shows the total.\n');
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'support.ts'), 'export const support = true;\n');
  return { ws, ctrl, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function strategyOutput(): Record<string, unknown> {
  return {
    groups: [
      {
        id: 'sign-in',
        area: 'auth',
        title: 'Sign in',
        inputs: ['PRD §1.1'],
        test_types: ['smoke', 'regression', 'api'],
        why: 'Core entry path',
      },
    ],
    excluded: [],
  };
}

function chatToolTurn(calls: Array<{ name: string; arguments: string }>, usage: Record<string, unknown>): Record<string, unknown> {
  return {
    choices: [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: calls.map((call, i) => ({ id: `call_${i}`, type: 'function', function: call })),
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage,
  };
}

function chatFinalTurn(text: string, usage: Record<string, unknown>): Record<string, unknown> {
  return { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage };
}

/** A strategist on a loopback openai-compatible stub, merged through the real profile path. */
function nativeStrategist(
  stubUrl: string,
  opts: { billing: 'api-capped' | 'self-hosted'; apiKeyEnv?: string; price?: { input_per_mtok: number; output_per_mtok: number } },
) {
  const profile = profileWithModels({
    providers: {
      stub_provider: {
        driver: 'openai-compatible',
        base_url: stubUrl,
        billing: opts.billing,
        ...(opts.apiKeyEnv ? { api_key_env: opts.apiKeyEnv } : {}),
      },
    },
    roles: {
      strategist: {
        provider: 'stub_provider',
        model: 'stub-model',
        model_family: 'stub-family',
        billing: opts.billing,
        ...(opts.billing === 'api-capped' ? { usd_cap: 5 } : {}),
      },
    },
    ...(opts.price ? { prices: { 'stub-model': opts.price } } : {}),
  });
  const merged = mergeProfileModels(loadRolesManifest(), profile);
  if ('errors' in merged) throw new Error(merged.errors.join('\n'));
  return {
    role: merged.manifest.roles['strategist'],
    providerConfig: merged.providers['stub_provider'],
    modelPrice: priceForModel(merged.prices, 'stub-model'),
  };
}

// ------------------------------------------------------------------ HTTP client

test('provider request headers merge case-insensitively and refuse client-owned and CR/LF headers', async () => {
  const merged = normalizeRequestHeaders({ 'Content-Type': 'text/plain', 'content-type': 'application/json', 'X-Trace': 'a' }, '{}');
  assert.deepEqual(merged, {
    'content-type': 'application/json',
    'x-trace': 'a',
    accept: 'application/json',
    'content-length': '2',
  });
  for (const name of ['Host', 'content-length', 'Transfer-Encoding', 'Connection', 'TE', 'Upgrade', 'Expect', 'Proxy-Authorization']) {
    assert.throws(() => normalizeRequestHeaders({ [name]: 'x' }, ''), /set by the client/, name);
  }
  assert.throws(() => normalizeRequestHeaders({ 'x-a': 'v\r\nInjected: 1' }, ''), /invalid HTTP header value/);
  assert.throws(() => normalizeRequestHeaders({ 'bad name': 'v' }, ''), /invalid HTTP header name/);

  // End to end on the loopback path: one Content-Type reaches the server, and a
  // smuggled Host is refused before any connection is made.
  const stub = await startStub(() => ({ ok: true }));
  try {
    const opts = {
      url: `${stub.url}/v1/chat/completions`,
      body: '{}',
      proxy: { host: '127.0.0.1', port: 1 },
      job: 'headers',
      allowedHosts: ['127.0.0.1'],
    };
    const res = await postJsonViaProxy({ ...opts, headers: { 'Content-Type': 'text/plain', 'content-type': 'application/json' } });
    assert.equal(res.status, 200);
    const contentTypes = stub.requests[0].rawHeaders.filter((_value, i, all) => i % 2 === 0 && all[i].toLowerCase() === 'content-type');
    assert.equal(contentTypes.length, 1);
    assert.equal(stub.requests[0].headers['content-type'], 'application/json');
    await assert.rejects(postJsonViaProxy({ ...opts, headers: { Host: 'other.example.test' } }), /set by the client/);
    assert.equal(stub.requests.length, 1);
  } finally {
    await stub.close();
  }
});

test('a transport error whose text contains 429 is an error, not a rate limit', async () => {
  const sockets = new Set<net.Socket>();
  const silent = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
  const port = (silent.address() as net.AddressInfo).port;
  try {
    const result = await postProviderJson(
      {
        provider: { alias: 'silent', driver: 'openai-compatible', base_url: `http://127.0.0.1:${port}` },
        proxy: { host: '127.0.0.1', port: 1 },
        jobId: 'silent',
        timeoutMs: 429,
      },
      '/v1/chat/completions',
      {},
      { model: 'm' },
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /timed out after 429ms/);
      assert.notEqual(result.rateLimited, true);
      assert.equal(result.status, undefined);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});

function makeLocalhostCertificate(dir: string): { key: string; cert: string } | null {
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const res = spawnSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ],
    { encoding: 'utf8' },
  );
  if (res.status !== 0 || !fs.existsSync(keyPath) || !fs.existsSync(certPath)) return null;
  return { key: fs.readFileSync(keyPath, 'utf8'), cert: fs.readFileSync(certPath, 'utf8') };
}

test('HTTPS goes through an authenticated CONNECT tunnel with certificate checks, chunked and length framing, caps and socket teardown', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-tls-')));
  const material = makeLocalhostCertificate(dir);
  if (!material) {
    fs.rmSync(dir, { recursive: true, force: true });
    t.skip('openssl is unavailable to create a loopback test certificate');
    return;
  }
  const serverSockets: Array<{ socket: tls.TLSSocket; closed: Promise<void> }> = [];
  const server = tls.createServer({ key: material.key, cert: material.cert }, (socket) => {
    socket.on('error', () => {});
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    serverSockets.push({ socket, closed });
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = Number(/content-length: (\d+)/i.exec(buffer.slice(0, end))?.[1] ?? 0);
      if (buffer.length < end + 4 + length) return;
      const target = buffer.split(' ')[1];
      buffer = '';
      if (target === '/chunked') {
        // Valid chunked body; the socket stays open after the last chunk.
        socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n');
        socket.write('5\r\n{"a":\r\n');
        socket.write('2\r\n1}\r\n0\r\n\r\n');
      } else if (target === '/length') {
        // The server ignores Connection: close; the client must tear down.
        socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 8\r\n\r\n{"b":22}');
      } else if (target === '/endless-size-line') {
        socket.write('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n');
        socket.write('1'.repeat(8000));
      } else if (target === '/bad-status') {
        socket.write('HTZP/9 not-http\r\ncontent-length: 0\r\n\r\n');
      } else if (target === '/redirect') {
        socket.write('HTTP/1.1 307 Temporary Redirect\r\nlocation: /elsewhere\r\ncontent-length: 0\r\n\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  const token = 'tls-test-proxy-token';
  const auditLog = path.join(dir, 'egress.jsonl');
  const proxy = createEgressProxy({ job: 'tls', allowedHosts: ['localhost'], allowedPorts: [port], auditLog, authToken: token });
  const proxyAddress = await proxy.listen();
  const base = {
    body: '{}',
    proxy: { host: proxyAddress.host, port: proxyAddress.port, authToken: token },
    job: 'tls',
    allowedHosts: ['localhost'],
    allowedPorts: [port],
    auditLog,
    timeoutMs: 5000,
  };
  const at = (target: string): string => `https://localhost:${port}${target}`;
  try {
    // Without the test trust anchor the self-signed certificate is refused.
    await assert.rejects(postJsonViaProxy({ ...base, url: at('/chunked') }), /self[- ]signed|certificate/i);

    const chunked = await postJsonViaProxy({ ...base, url: at('/chunked'), ca: material.cert });
    assert.equal(chunked.status, 200);
    assert.deepEqual(JSON.parse(chunked.body), { a: 1 });

    const length = await postJsonViaProxy({ ...base, url: at('/length'), ca: material.cert });
    assert.deepEqual(JSON.parse(length.body), { b: 22 });
    const last = serverSockets[serverSockets.length - 1];
    await Promise.race([
      last.closed,
      new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('client kept the tunnel open after the response')), 2000)),
    ]);

    await assert.rejects(
      postJsonViaProxy({ ...base, url: at('/endless-size-line'), ca: material.cert }),
      /invalid chunk size line|exceeds/,
    );
    await assert.rejects(postJsonViaProxy({ ...base, url: at('/redirect'), ca: material.cert }), /redirect \(307\) refused/);
    // A malformed status line rejects this request; it does not throw inside
    // the socket handler (which would crash the whole orchestrator).
    await assert.rejects(postJsonViaProxy({ ...base, url: at('/bad-status'), ca: material.cert }), /invalid HTTP status line/);
    // A bad header is refused before any socket opens.
    await assert.rejects(
      postJsonViaProxy({ ...base, url: at('/chunked'), ca: material.cert, headers: { 'Transfer-Encoding': 'chunked' } }),
      /set by the client/,
    );

    // The proxy audited the CONNECTs and never logged the token.
    const audit = fs.readFileSync(auditLog, 'utf8');
    assert.match(audit, /"allowed":true/);
    assert.equal(audit.includes(token), false);
  } finally {
    await proxy.close();
    for (const entry of serverSockets) entry.socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bytes after the CONNECT reply fail the tunnel closed instead of being read as the response', async () => {
  const sockets = new Set<net.Socket>();
  const fakeProxy = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', () => socket.write('HTTP/1.1 200 Connection Established\r\n\r\nHTTP/1.1 200 OK\r\n\r\n{}'));
  });
  await new Promise<void>((resolve) => fakeProxy.listen(0, '127.0.0.1', () => resolve()));
  const port = (fakeProxy.address() as net.AddressInfo).port;
  try {
    await assert.rejects(
      postJsonViaProxy({
        url: 'https://localhost/v1/messages',
        body: '{}',
        proxy: { host: '127.0.0.1', port },
        job: 'connect-extra',
        allowedHosts: ['localhost'],
        timeoutMs: 3000,
      }),
      /unexpected bytes after the CONNECT response/,
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => fakeProxy.close(() => resolve()));
  }
});

// ------------------------------------------------------------------ profile and roles

test('provider base_url refuses metadata, unspecified, link-local, multicast and IPv4-embedding hosts', () => {
  const refused = [
    '169.254.169.254',
    '2852039166', // 169.254.169.254 as one integer; the URL parser normalizes it
    '0.0.0.0',
    '224.0.0.1',
    '[::]',
    '[::ffff:169.254.169.254]',
    '[::ffff:127.0.0.1]',
    '[64:ff9b::a9fe:a9fe]',
    '[fe80::1]',
    '[fd00:ec2::254]',
    'metadata.google.internal',
  ];
  for (const host of refused) {
    const url = 'https://' + host + '/v1';
    assert.throws(() => providerAllowedHosts(url), /provider base_url host/, host);
    const validation = validateTargetProfile(
      rawProfileWithModels({ providers: { p: { driver: 'openai-compatible', base_url: url } } }),
    );
    assert.equal(validation.ok, false, host);
    if ('errors' in validation) {
      assert.ok(validation.errors.some((error) => /base_url/.test(error) && /must not target/.test(error)), validation.errors.join('\n'));
    }
  }
  const accepted = ['https://api.openai.com/v1', 'https://' + '10.0.0.5:8443', 'http://127.0.0.1:11434', 'http://[::1]:8080', 'http://localhost:9000'];
  for (const url of accepted) {
    assert.equal(providerAllowedHosts(url).length, 1, url);
    const validation = validateTargetProfile(
      rawProfileWithModels({ providers: { p: { driver: 'openai-compatible', base_url: url } } }),
    );
    assert.equal(validation.ok, true, `${url}: ${'errors' in validation ? validation.errors.join('; ') : ''}`);
  }
});

test('profile provider headers refuse credential, cookie, framing and hop-by-hop headers in any case', () => {
  for (const name of ['Host', 'Content-Length', 'transfer-encoding', 'Connection', 'Cookie', 'api-key', 'Upgrade', 'TE']) {
    const validation = validateTargetProfile(
      rawProfileWithModels({
        providers: { p: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:1', headers: { [name]: 'value' } } },
      }),
    );
    assert.equal(validation.ok, false, name);
  }
  const ok = validateTargetProfile(
    rawProfileWithModels({
      providers: { p: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:1', headers: { 'anthropic-beta': 'tools-2026' } } },
    }),
  );
  assert.equal(ok.ok, true);
});

test('native drivers cannot run under subscription billing, and fallbacks get the same spend bounds', () => {
  const base = loadRolesManifest();
  const errorsOf = (models: Record<string, unknown>): string[] => {
    const merged = mergeProfileModels(base, profileWithModels(models));
    return 'errors' in merged ? merged.errors : [];
  };

  // The roles.yaml strategist is subscription; switching it to a native driver
  // without billing would have left a metered API with no USD cap at all.
  assert.ok(
    errorsOf({ roles: { strategist: { provider: 'anthropic', model: 'claude-strategist-x', model_family: 'test-anthropic' } } })
      .some((error) => /strategist: native provider "anthropic" \(anthropic\) cannot use subscription billing/.test(error)),
  );
  assert.ok(
    errorsOf({
      providers: { compat: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:1', billing: 'subscription' } },
      roles: { strategist: { provider: 'compat', model: 'm', model_family: 'test-compat' } },
    }).some((error) => /cannot use subscription billing/.test(error)),
  );
  // A subscription role's native fallback is refused too.
  assert.ok(
    errorsOf({
      roles: { strategist: { fallback: { provider: 'anthropic', model: 'claude-fallback-x', model_family: 'test-anthropic' } } },
    }).some((error) => /strategist: fallback on native provider "anthropic" .*subscription/.test(error)),
  );
  // A self-hosted role may not fall back to a public endpoint.
  assert.ok(
    errorsOf({
      providers: {
        local: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:1', billing: 'self-hosted' },
        remote: { driver: 'openai-compatible', base_url: 'https://llm.example.com/v1', billing: 'self-hosted' },
      },
      roles: {
        strategist: {
          provider: 'local',
          model: 'local-model',
          model_family: 'test-local',
          billing: 'self-hosted',
          fallback: { provider: 'remote', model: 'remote-model', model_family: 'test-remote' },
        },
      },
    }).some((error) => /self-hosted fallback requires a loopback or RFC1918 private base_url/.test(error)),
  );
  // Positive control: api-capped with a cap and a price merges.
  assert.deepEqual(
    errorsOf({
      roles: {
        strategist: { provider: 'anthropic', model: 'claude-strategist-x', model_family: 'test-anthropic', billing: 'api-capped', usd_cap: 2 },
      },
      prices: { 'claude-strategist-x': { input_per_mtok: 3, output_per_mtok: 15 } },
    }),
    [],
  );
});

test('the auditor invariant fails closed on a fallback without a family and on the same model behind a gateway prefix', () => {
  const base = loadRolesManifest();
  const noFamily = mergeProfileModels(
    base,
    profileWithModels({ roles: { auditor: { fallback: { provider: 'opencode', model: 'opencode-go/some-other-auditor' } } } }),
  );
  assert.equal(noFamily.ok, false);
  if ('errors' in noFamily) {
    assert.ok(noFamily.errors.some((error) => /auditor fallback .* has no model_family/.test(error)), noFamily.errors.join('\n'));
  }

  // roles.yaml runs the auditor as `<gateway>/<model>`; the analyst on a
  // native endpoint serving the same model id under a different family label
  // is still the same model.
  const auditorModel = base.roles['auditor'].model;
  const tail = auditorModel.slice(auditorModel.lastIndexOf('/') + 1);
  assert.notEqual(tail, auditorModel, 'the roles.yaml auditor model carries a gateway prefix');
  const sameModel = mergeProfileModels(
    base,
    profileWithModels({
      providers: { lab: { driver: 'openai-compatible', base_url: 'http://127.0.0.1:1', billing: 'self-hosted' } },
      roles: { analyst: { provider: 'lab', model: tail, model_family: 'test-lab-family', billing: 'self-hosted' } },
    }),
  );
  assert.equal(sameModel.ok, false);
  if ('errors' in sameModel) {
    assert.ok(sameModel.errors.some((error) => /auditor .* must use a different model from analyst/.test(error)), sameModel.errors.join('\n'));
  }
});

// ------------------------------------------------------------------ drivers

test('drivers price cached prompt tokens once, count Gemini thought tokens, and use the right output-limit field', async () => {
  const stub = await startStub((req) => {
    if (req.url.startsWith('/v1beta/')) {
      return {
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 25 },
      };
    }
    return {
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } },
      error: null,
    };
  });
  try {
    const ctx = (driver: 'openai' | 'openai-compatible' | 'gemini') => ({
      provider: { alias: driver, driver, base_url: stub.url, api_key_env: 'QA_KEY_UNUSED', resolveApiKey: () => 'test-driver-key' },
      proxy: { host: '127.0.0.1', port: 1 },
      jobId: `usage-${driver}`,
      timeoutMs: 5000,
    });
    const turn = { model: 'usage-model', messages: [{ role: 'user' as const, content: 'hi' }] };

    const openai = await openAIDriver.complete(turn, ctx('openai'));
    assert.equal(openai.ok, true, openai.error);
    assert.deepEqual(openai.usage, { inputTokens: 60, outputTokens: 10, cacheReadTokens: 40, cacheCreationTokens: 0 });
    const openaiBody = JSON.parse(stub.requests[0].body) as Record<string, unknown>;
    assert.equal(openaiBody.max_completion_tokens, 4096);
    assert.equal('max_tokens' in openaiBody, false);

    // `"error": null` in a successful body is not an error.
    const compat = await openAICompatibleDriver.complete(turn, ctx('openai-compatible'));
    assert.equal(compat.ok, true, compat.error);
    const compatBody = JSON.parse(stub.requests[1].body) as Record<string, unknown>;
    assert.equal(compatBody.max_tokens, 4096);

    const gemini = await geminiDriver.complete({ ...turn, model: 'models/gemini-usage-1.5' }, ctx('gemini'));
    assert.equal(gemini.ok, true, gemini.error);
    assert.equal(stub.requests[2].url, '/v1beta/models/gemini-usage-1.5:generateContent');
    assert.deepEqual(gemini.usage, { inputTokens: 60, outputTokens: 35, cacheReadTokens: 40, cacheCreationTokens: 0 });

    const before = stub.requests.length;
    for (const model of ['../files', 'gemini/../../v1/files', 'gemini?alt=sse', 'gemini#x', '%2e%2e', '']) {
      const refused = await geminiDriver.complete({ ...turn, model }, ctx('gemini'));
      assert.equal(refused.ok, false, model);
      assert.match(refused.error ?? '', /Gemini model id must match/);
    }
    assert.equal(stub.requests.length, before, 'a refused model id sends no request');
  } finally {
    await stub.close();
  }
});

// ------------------------------------------------------------------ native adapter

test('malformed tool arguments get a structured tool error and the turn loop goes on, with every turn metered', async () => {
  const fixture = makeWorkspace('v2-native-badargs-');
  const stub = await startStub((_req, index) =>
    index === 0
      ? chatToolTurn([{ name: 'read_file', arguments: '{"path": "inputs/docs/prd.md"' }], { prompt_tokens: 100, completion_tokens: 10 })
      : chatFinalTurn(JSON.stringify(strategyOutput()), { prompt_tokens: 200, completion_tokens: 20 }),
  );
  try {
    const { role, providerConfig } = nativeStrategist(stub.url, { billing: 'self-hosted' });
    const res = await runNativeJob({
      jobId: 'bad-args',
      role,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/strategy.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      gateContext: { statements: [], tickets: [], active_sprints: [] },
      provider: role.provider,
      model: role.model,
      providerConfig,
    });
    assert.equal(res.status, 'ok', res.error);
    assert.deepEqual(res.parsed, strategyOutput());
    assert.equal(stub.requests.length, 2);
    assert.match(stub.requests[1].body, /invalid arguments for read_file: tool arguments are not valid JSON/);
    assert.equal(res.usage.turns, 2);
    assert.equal(res.usage.inputTokens, 300, 'the turn with malformed arguments is still metered');
    assert.equal(res.usage.outputTokens, 30);
  } finally {
    await stub.close();
    fixture.cleanup();
  }
});

test('an api-capped native job stops inside its turn loop when its remaining USD budget is spent', async () => {
  const fixture = makeWorkspace('v2-native-usdcap-');
  // Every turn asks for another read: only a cap can end this loop. One turn
  // costs 1000 input tokens at USD 1000 per MTok = USD 1.
  const stub = await startStub(() =>
    chatToolTurn([{ name: 'read_file', arguments: JSON.stringify({ path: 'inputs/docs/prd.md' }) }], { prompt_tokens: 1000, completion_tokens: 0 }),
  );
  try {
    const { role, providerConfig, modelPrice } = nativeStrategist(stub.url, {
      billing: 'api-capped',
      price: { input_per_mtok: 1000, output_per_mtok: 1000 },
    });
    const res = await runNativeJob({
      jobId: 'usd-cap',
      role,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath: 'work/strategy.json',
      prompt: 'Return JSON.',
      contextFiles: [],
      gateContext: { statements: [], tickets: [], active_sprints: [] },
      provider: role.provider,
      model: role.model,
      providerConfig,
      modelPrice,
      jobTurnCap: 20,
      usdBudgetRemaining: 2.5,
    });
    assert.equal(res.status, 'error');
    assert.match(res.error ?? '', /USD cap reached inside the job/);
    assert.equal(stub.requests.length, 3, 'turns at USD 0, 1 and 2 run; the fourth would exceed USD 2.5');
    assert.equal(res.usage.costUsd, 3);
  } finally {
    await stub.close();
    fixture.cleanup();
  }
});

test('the engine passes the remaining role USD budget so one native job pauses the run at the cap', async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-engine-cap-')));
  const ws = path.join(parent, 'workspace');
  const stub = await startStub(() =>
    chatToolTurn([{ name: 'read_file', arguments: JSON.stringify({ path: 'inputs/statement-inventory.json' }) }], {
      prompt_tokens: 2000,
      completion_tokens: 0,
    }),
  );
  try {
    initWorkspace('baseline-clean', ws);
    const profile = profileWithModels({
      providers: { capped: { driver: 'openai-compatible', base_url: stub.url, billing: 'api-capped' } },
      roles: {
        strategist: { provider: 'capped', model: 'capped-model', model_family: 'test-capped', billing: 'api-capped', usd_cap: 1 },
      },
      // One turn: 2000 tokens at USD 1000 per MTok = USD 2, over the USD 1 role cap.
      prices: { 'capped-model': { input_per_mtok: 1000, output_per_mtok: 1000 } },
    });
    const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
      if (req.role.id !== 'watcher') throw new Error(`unexpected fake role: ${req.role.id}`);
      return {
        status: 'ok',
        parsed: { date: '2026-03-09', tickets: [], chat: [], quoted_instructions: [] },
        usage: { ...EMPTY_USAGE('fake'), turns: 1, durationMs: 1 },
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
      };
    });
    // preflight off: the run pauses in Stage 2 and this test has no live target.
    const result = await runPipeline({ workspaceDir: ws, adapters: { opencode: fake, fake }, profile, autoAcceptStrategy: true, preflight: false });
    assert.equal(result.status, 'paused_budget', result.message);
    assert.equal(stub.requests.length, 1, 'the job stopped after the first turn spent the role cap');
    const strategist = result.state.jobs['strategist'];
    assert.equal(strategist?.status, 'paused_budget');
    assert.equal(strategist?.usage.costUsd, 2);
  } finally {
    await stub.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('an unexpected native error is scrubbed of the API key like every other exit', async () => {
  const fixture = makeWorkspace('v2-native-scrub-');
  const key = 'plainkeyvalue4242scrub';
  const cleanupEnv = setEnv({ QA_KEY_SCRUB_CHECK: key });
  const stub = await startStub(() => chatFinalTurn('{}', { prompt_tokens: 1, completion_tokens: 1 }));
  try {
    // A directory where the output file belongs makes the pre-run output
    // check throw with the output path, which here contains the key.
    const outputPath = `work/${key}.json`;
    fs.mkdirSync(path.join(fixture.ws, outputPath), { recursive: true });
    const { role, providerConfig, modelPrice } = nativeStrategist(stub.url, {
      billing: 'api-capped',
      apiKeyEnv: 'QA_KEY_SCRUB_CHECK',
      price: { input_per_mtok: 1, output_per_mtok: 1 },
    });
    const res = await runNativeJob({
      jobId: 'scrub-catch',
      role,
      attempt: 1,
      workspaceDir: fixture.ws,
      controlDir: fixture.ctrl,
      outputPath,
      prompt: 'Return JSON.',
      contextFiles: [],
      provider: role.provider,
      model: role.model,
      providerConfig,
      modelPrice,
    });
    assert.equal(res.status, 'error');
    assert.match(res.error ?? '', /not a regular file/);
    assert.equal(JSON.stringify(res).includes(key), false, JSON.stringify(res));
    assert.match(res.error ?? '', /\[REDACTED_API_KEY\]/);
    assert.equal(stub.requests.length, 0);
  } finally {
    cleanupEnv();
    await stub.close();
    fixture.cleanup();
  }
});

test('the edit trace records the edited path even when the model adds its own filePath argument', () => {
  const entry = nativeTraceEntry({
    id: 'call_0',
    name: 'edit_file',
    arguments: { path: 'e2e/web/a.spec.ts', filePath: 'work/other.json', old_string: 'a', new_string: 'b' },
  });
  assert.equal(entry.tool, 'edit');
  assert.equal((JSON.parse(entry.input) as { filePath: string }).filePath, 'e2e/web/a.spec.ts');
});

// ------------------------------------------------------------------ sandboxed worker

function workerRequest(fixture: Fixture, roleId: 'strategist' | 'automation-api'): JobRequest {
  const role = loadRolesManifest().roles[roleId];
  return {
    jobId: `worker-${roleId}`,
    role,
    ...(roleId === 'automation-api' ? { area: 'auth' } : {}),
    attempt: 1,
    workspaceDir: fixture.ws,
    controlDir: fixture.ctrl,
    outputPath: roleId === 'automation-api' ? 'work/automation/api-auth.json' : 'work/strategy.json',
    prompt: '',
    contextFiles: [],
    provider: role.provider,
    model: role.model,
  };
}

test('a tool worker that dies mid-write rejects its calls instead of crashing the orchestrator with EPIPE', async (t) => {
  let backend;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    t.skip(`sandbox backend unavailable: ${(error as Error).message}`);
    return;
  }
  const fixture = makeWorkspace('v2-native-epipe-');
  const jobTmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-epipe-tmp-')));
  try {
    const worker = await startSandboxedToolWorker({ req: workerRequest(fixture, 'strategist'), backend, jobTmpDir });
    assert.ok(worker.pid);
    process.kill(worker.pid, 'SIGKILL');
    // Large frames keep writes in flight while the reader dies.
    const big = 'x'.repeat(256 * 1024);
    const outcomes: Array<Promise<'resolved' | 'rejected'>> = [];
    for (let i = 0; i < 40; i += 1) {
      outcomes.push(worker.call('read_file', { path: big }, 5000).then(() => 'resolved' as const, () => 'rejected' as const));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const settled = await Promise.all(outcomes);
    assert.ok(settled.every((entry) => entry === 'rejected'), 'every call to a dead worker is rejected');
    await worker.close();
  } finally {
    fixture.cleanup();
    fs.rmSync(jobTmpDir, { recursive: true, force: true });
  }
});

test('edit_file replaces text literally, without expanding $ patterns in new_string', async (t) => {
  let backend;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    t.skip(`sandbox backend unavailable: ${(error as Error).message}`);
    return;
  }
  const fixture = makeWorkspace('v2-native-edit-');
  const jobTmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-edit-tmp-')));
  try {
    const worker = await startSandboxedToolWorker({ req: workerRequest(fixture, 'automation-api'), backend, jobTmpDir });
    try {
      await worker.call('write_file', { path: 'e2e/web/dollar.spec.ts', content: 'const a = "OLD";\nconst b = "OLD";\n' });
      const literal = "$&-$'-$`-$$-$1";
      await worker.call('edit_file', { path: 'e2e/web/dollar.spec.ts', old_string: 'OLD', new_string: literal });
      assert.equal(
        fs.readFileSync(path.join(fixture.ws, 'e2e/web/dollar.spec.ts'), 'utf8'),
        `const a = "${literal}";\nconst b = "OLD";\n`,
      );
    } finally {
      await worker.close();
    }
  } finally {
    fixture.cleanup();
    fs.rmSync(jobTmpDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ report

test('a job that ran on the role fallback reports the fallback model family', () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-report-fb-')));
  const ws = path.join(parent, 'workspace');
  try {
    initWorkspace('baseline-clean', ws);
    const manifest = structuredClone(loadRolesManifest());
    manifest.roles['strategist'].fallback = { provider: 'anthropic', model: 'claude-fallback-x', model_family: 'test-fallback-family' };
    const controlDir = controlDirFor(ws);
    const state = loadRunState(controlDir);
    state.jobs['strategist'] = {
      jobId: 'strategist',
      role: 'strategist',
      status: 'done',
      attempts: 1,
      provider: 'anthropic',
      model: 'claude-fallback-x',
      outputPath: 'work/strategy.json',
      usage: { ...EMPTY_USAGE('api-billed'), inputTokens: 10, outputTokens: 5, turns: 1 },
      gateErrors: [],
    };
    saveRunState(controlDir, state);
    const report = buildRunReport(ws, { rolesManifest: manifest });
    const row = report.jobs.find((job) => job.jobId === 'strategist');
    assert.equal(row?.family, 'test-fallback-family');
    assert.equal(row?.model, 'claude-fallback-x');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
