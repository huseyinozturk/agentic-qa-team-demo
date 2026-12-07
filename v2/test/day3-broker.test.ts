import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { buildRunnerSandboxProfile, isSandboxExecAvailable, SANDBOX_EXEC_BIN } from '../adapters/index.ts';
import { collectMissingTestIds, extractAppRoutes } from '../orchestrator/gates.ts';
import { defaultPageTextCollector } from '../orchestrator/engine.ts';
import { extractCaseAssertions } from '../orchestrator/mapping.ts';
import { createBrokerServer } from '../broker/server.ts';
import { buildRunnerEnv, runSpecList } from '../broker/tools.ts';

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'day3-broker-'));
  fs.mkdirSync(path.join(dir, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'work', 'cases'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'results'), { recursive: true });
  return dir;
}

async function call(base: string, token: string, body: unknown, origin?: string): Promise<Response> {
  return fetch(base, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
}

test('runner profile seals writes by default, credentials, host UNIX sockets, and external networking', () => {
  const profile = buildRunnerSandboxProfile({ workspaceDir: '/work/job', jobTmpDir: '/tmp/job', controlDir: '/work/control' });
  assert.match(profile, /\(deny file-write\*\)/);
  assert.match(profile, /\(deny file-read\* \(subpath "[^"]+"\)\)/);
  assert.match(profile, /\(deny network-outbound\)/);
  assert.match(profile, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/);
  assert.doesNotMatch(profile, /\(allow network-outbound \(remote unix-socket\)\)/);
  assert.match(profile, /\(deny network-inbound\)/);
  assert.match(profile, /\(deny network-bind\)/);
  assert.match(profile, /job/);
  assert.match(profile, /control/);
});

test('runner jail blocks writes outside workspace/tmp and host UNIX socket connections', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('requires macOS Seatbelt');
    return;
  }
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'day3-escape-')));
  const ws = path.join(base, 'ws');
  const jobTmp = path.join(base, 'job-tmp');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(path.join(ws, 'results'), { recursive: true });
  fs.mkdirSync(jobTmp, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const profilePath = path.join(base, 'runner.sb');
  fs.writeFileSync(profilePath, buildRunnerSandboxProfile({ workspaceDir: ws, jobTmpDir: jobTmp }));

  // Host UNIX socket placed outside jobTmp (mirrors host daemons like Colima docker.sock)
  const sockPath = path.join(outsideDir, 'host.sock');
  const unixServer = net.createServer((socket) => socket.end('host-daemon-secret\n'));
  await new Promise<void>((resolve, reject) => {
    unixServer.once('error', reject);
    unixServer.listen(sockPath, () => resolve());
  });
  try {
    // 1. Writing outside workspace/jobTmp (both sibling dir and host shared dir) must fail with EPERM.
    const sharedDir = path.join(path.dirname(os.homedir()), 'Shared');
    const writeTargets = [path.join(outsideDir, 'pwn.txt')];
    if (fs.existsSync(sharedDir)) writeTargets.push(path.join(sharedDir, `qa-runner-probe-${process.pid}.txt`));
    for (const target of writeTargets) {
      const writeRes = spawnSync(
        SANDBOX_EXEC_BIN,
        [
          '-f',
          profilePath,
          process.execPath,
          '-e',
          'try { require("node:fs").writeFileSync(process.argv[1], "x"); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(2); }',
          target,
        ],
        { cwd: ws, env: buildRunnerEnv(ws, jobTmp), encoding: 'utf8' },
      );
      assert.equal(writeRes.status, 2, `runner jail must refuse write to ${target}`);
      assert.match(writeRes.stderr, /EPERM|EACCES/);
      assert.equal(fs.existsSync(target), false);
    }

    // 2. Writing inside results/ must succeed.
    const okWrite = spawnSync(
      SANDBOX_EXEC_BIN,
      [
        '-f',
        profilePath,
        process.execPath,
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], "ok");',
        path.join(ws, 'results', 'ok.txt'),
      ],
      { cwd: ws, env: buildRunnerEnv(ws, jobTmp), encoding: 'utf8' },
    );
    assert.equal(okWrite.status, 0, `expected results/ write to succeed: ${okWrite.stderr}`);

    // 3. Connecting to a host UNIX socket must fail with EPERM/EACCES.
    const unixAttempt = spawnSync(
      SANDBOX_EXEC_BIN,
      [
        '-f',
        profilePath,
        process.execPath,
        '-e',
        [
          'const net = require("node:net");',
          'const s = net.createConnection(process.argv[1]);',
          's.once("data", (d) => { console.log(String(d)); process.exit(0); });',
          's.once("connect", () => { s.end(); process.exit(0); });',
          's.once("error", (e) => { console.error(e.code || e.message); process.exit(1); });',
          'setTimeout(() => process.exit(3), 3000);',
        ].join(''),
        sockPath,
      ],
      { cwd: ws, env: buildRunnerEnv(ws, jobTmp), encoding: 'utf8' },
    );
    assert.equal(unixAttempt.status, 1, 'runner jail must refuse host UNIX socket connections');
    assert.match(unixAttempt.stderr, /EPERM|EACCES/);
    assert.doesNotMatch(unixAttempt.stdout, /host-daemon-secret/);
  } finally {
    await new Promise<void>((resolve) => unixServer.close(() => resolve()));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runner jail uses an allowlisted environment and drops host secret variables', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('requires macOS Seatbelt');
    return;
  }
  const prevKey = process.env.V2_PROBE_API_KEY;
  const prevTok = process.env.V2_PROBE_TOKEN;
  process.env.V2_PROBE_API_KEY = 'secret-api-marker';
  process.env.V2_PROBE_TOKEN = 'secret-token-marker';
  const workspaceDir = temp();
  fs.writeFileSync(
    path.join(workspaceDir, 'e2e', 'web', 'playwright.config.ts'),
    "import { defineConfig } from '@playwright/test'; export default defineConfig({ testDir: '.' });\n",
  );
  fs.writeFileSync(
    path.join(workspaceDir, 'e2e', 'web', 'cart-001-env.spec.ts'),
    [
      '// case: cart-001',
      '// tickets: [none]',
      '// name: env leak check',
      '// tags: [regression]',
      "import { test, expect } from '@playwright/test';",
      'if (process.env.V2_PROBE_API_KEY || process.env.V2_PROBE_TOKEN) throw new Error("ENV_LEAKED:" + process.env.V2_PROBE_API_KEY + ":" + process.env.V2_PROBE_TOKEN);',
      "test('env clean', async () => { expect(1).toBe(1); });",
      '',
    ].join('\n'),
  );
  try {
    const built = buildRunnerEnv(workspaceDir, path.join(workspaceDir, 'tmp'));
    assert.equal(built.V2_PROBE_API_KEY, undefined);
    assert.equal(built.V2_PROBE_TOKEN, undefined);
    assert.equal(built.HOME, path.join(workspaceDir, 'tmp'));

    const res = await runSpecList({ jobId: 'env-check', role: 'automation-web', allowedTools: ['spec_list'], workspaceDir });
    const spec = (res as { specs: Array<{ load_error: string | null }> }).specs[0];
    assert.equal(spec.load_error, null, `host secret env leaked into runner jail: ${spec.load_error}`);
  } finally {
    if (prevKey === undefined) delete process.env.V2_PROBE_API_KEY;
    else process.env.V2_PROBE_API_KEY = prevKey;
    if (prevTok === undefined) delete process.env.V2_PROBE_TOKEN;
    else process.env.V2_PROBE_TOKEN = prevTok;
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('broker authenticates, filters tools, enforces RBAC, and audits calls', async () => {
  const workspaceDir = temp();
  const auditLog = path.join(workspaceDir, 'audit.jsonl');
  const broker = createBrokerServer({ auditLog });
  const token = broker.registerJobToken({ jobId: 'job-1', role: 'automation-web', allowedTools: ['spec_lint'], workspaceDir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(base, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await call(base, 'bad', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
    assert.equal((await call(base, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'https://evil.example.test/x')).status, 403);
    const listed = await (await call(base, token, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).json() as any;
    assert.deepEqual(listed.result.tools.map((t: any) => t.name), ['spec_lint']);
    // RBAC must reject disallowed tools with 403 even when arguments are invalid.
    const deniedInvalid = await call(base, token, { jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'spec_run', arguments: { bad: true } } });
    assert.equal(deniedInvalid.status, 403);
    const denied = await call(base, token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'spec_run', arguments: { flows: ['cart-001'] } } });
    assert.equal(denied.status, 403);
    const lint = await (await call(base, token, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'spec_lint', arguments: { files: ['e2e/web/nope.spec.ts'] } } })).json() as any;
    assert.equal(lint.result.structuredContent.results[0].problems[0].line, 1);
    const line = JSON.parse(fs.readFileSync(auditLog, 'utf8').trim().split('\n').at(-1)!);
    assert.deepEqual(Object.keys(line).sort(), ['args_sha256', 'job', 'ms', 'result_sha256', 'tool', 'untrusted']);
    assert.equal(line.job, 'job-1');
    assert.equal(line.tool, 'spec_lint');
    assert.equal(line.untrusted, false);
    // Any JSON-RPC notification returns 202.
    assert.equal((await call(base, token, { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} })).status, 202);
    // Oversized request bodies are rejected with 413.
    const huge = await fetch(base, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: 'x'.repeat(1_100_000),
    });
    assert.equal(huge.status, 413);
  } finally {
    await broker.close();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('broker rejects strict aria route combinations', async () => {
  const workspaceDir = temp();
  const broker = createBrokerServer();
  const token = broker.registerJobToken({ jobId: 'job-aria', role: 'automation-web', allowedTools: ['aria_snapshot'], workspaceDir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const args of [
      { as: 'guest', route: '//evil.example' },
      { as: 'guest', route: 'https://evil.example.test/x' },
      { as: 'guest' },
      { as: 'guest', route: '/signin', new_order: true },
      { as: 'customer', new_order: true, route: '/signin' },
    ]) {
      const response = await call(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aria_snapshot', arguments: args } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).error.code, -32602);
    }
  } finally {
    await broker.close();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('spec list loads valid specs cleanly and seals top-level code in the runner jail', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('requires macOS Seatbelt');
    return;
  }
  const workspaceDir = temp();
  const secretDir = fs.mkdtempSync(path.join(os.homedir(), '.day3-auth-'));
  const secret = path.join(secretDir, 'credential.txt');
  fs.writeFileSync(secret, 'secret-value');
  fs.writeFileSync(path.join(workspaceDir, 'e2e', 'web', 'playwright.config.ts'), "import { defineConfig } from '@playwright/test'; export default defineConfig({ testDir: '.' });\n");
  const validSpecText = [
    '// case: cart-001',
    '// tickets: [none]',
    '// name: valid list test',
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "test('cart-001 valid check', async () => { expect(1).toBe(1); });",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(workspaceDir, 'e2e', 'web', 'cart-001-valid.spec.ts'), validSpecText);
  fs.writeFileSync(path.join(workspaceDir, 'e2e', 'web', 'cart-002-secret.spec.ts'), [
    '// case: cart-002', '// tickets: [none]', '// name: jail test', '// tags: [regression]',
    `import fs from 'node:fs'; fs.readFileSync(${JSON.stringify(secret)});`,
  ].join('\n'));
  try {
    const result = await runSpecList({ jobId: 'list-jail', role: 'automation-web', allowedTools: ['spec_list'], workspaceDir });
    const specs = (result as { specs: Array<{ file: string; case_ids: string[]; sha256: string; load_error: string | null }> }).specs;
    assert.equal(specs.length, 2);
    const valid = specs.find((s) => s.file === 'e2e/web/cart-001-valid.spec.ts');
    assert.ok(valid);
    assert.equal(valid.load_error, null);
    assert.deepEqual(valid.case_ids, ['cart-001']);
    assert.equal(valid.sha256, crypto.createHash('sha256').update(validSpecText).digest('hex'));
    const blocked = specs.find((s) => s.file === 'e2e/web/cart-002-secret.spec.ts');
    assert.ok(blocked?.load_error);
    assert.doesNotMatch(blocked.load_error!, /secret-value/);
  } finally {
    fs.rmSync(secretDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('spec lint parses statically without execution and checks item mapping', async () => {
  const workspaceDir = temp();
  const marker = path.join(workspaceDir, 'should-not-exist.txt');
  fs.mkdirSync(path.join(workspaceDir, 'app-facts'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'app-facts', 'testids.json'), JSON.stringify({ static: ['cart-total'], dynamic: [] }));
  fs.writeFileSync(
    path.join(workspaceDir, 'work', 'cases', 'cart.json'),
    JSON.stringify({
      area: 'cart',
      rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'c', expected: 'e' }],
      cases: [
        {
          id: 'cart-001',
          title: 'Cart total',
          type: 'regression',
          suite: 'regression',
          group: 'cart',
          tickets: [],
          status: 'ready',
          covers_rules: ['R1'],
          can_fail_rationale: 'ui',
          steps: [
            {
              kind: 'check',
              action: 'open #/cart',
              expected: 'shows total',
              sources: ['PRD §1.1'],
              items: [
                { id: 'cart-001.1.a', kind: 'expectation', text: 'total shown', source: 'PRD §1.1' },
                { id: 'cart-001.1.b', kind: 'expectation', text: 'currency shown', source: 'PRD §1.1' },
              ],
            },
          ],
        },
      ],
      clarifications: [],
    }),
  );
  fs.writeFileSync(
    path.join(workspaceDir, 'e2e', 'web', 'cart-001-lint.spec.ts'),
    [
      '// case: cart-001',
      '// tickets: [none]',
      '// name: lint mapping test',
      '// tags: [regression]',
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'executed');`,
      "import { test, expect } from '@playwright/test';",
      "test.skip('bad', async ({ page }) => {",
      "  await expect(page.getByTestId('cart-total'), 'cart-001.1.a').toBeVisible();",
      "  await expect(page.getByTestId('cart-total'), 'cart-001.9.z').toBeVisible();",
      '});',
      '',
    ].join('\n'),
  );
  const broker = createBrokerServer();
  const token = broker.registerJobToken({ jobId: 'job-lint', role: 'automation-web', area: 'cart', allowedTools: ['spec_lint'], workspaceDir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await (await call(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spec_lint', arguments: { files: ['e2e/web/cart-001-lint.spec.ts'] } } })).json() as any;
    assert.equal(fs.existsSync(marker), false, 'spec_lint must never execute top-level spec code');
    const fileRes = res.result.structuredContent.results[0];
    assert.equal(fileRes.ok, false);
    assert.ok(fileRes.problems.some((p: any) => p.rule === 'forbidden-construct' && p.line === 7));
    assert.ok(fileRes.problems.some((p: any) => p.rule === 'mapping' && /cart-001\.1\.b/.test(p.message)));
    assert.ok(fileRes.problems.some((p: any) => p.rule === 'mapping' && /cart-001\.9\.z/.test(p.message) && p.line === 9));
  } finally {
    await broker.close();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('aria_snapshot rejects both HTTP 302 and client-side off-origin redirects without returning a snapshot', async () => {
  const workspaceDir = temp();
  const target = http.createServer((_req, res) => {
    const body = '<html><body><main data-testid="secret-off-origin">off origin secret</main></body></html>';
    res.writeHead(200, { 'content-type': 'text/html', connection: 'close', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetPort = (target.address() as { port: number }).port;

  // Server 1: HTTP 302 off-origin redirect (127.0.0.1:<p1> -> 127.0.0.1:<targetPort>)
  const httpRedirect = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/other`, connection: 'close' });
    res.end();
  });
  await new Promise<void>((resolve) => httpRedirect.listen(0, '127.0.0.1', resolve));
  const httpRedirectPort = (httpRedirect.address() as { port: number }).port;

  // Server 2: Client-side JS off-origin redirect after initial load
  const jsRedirect = http.createServer((_req, res) => {
    const body = `<html><body><script>setTimeout(() => { window.location.href = 'http://127.0.0.1:${targetPort}/other'; }, 50);</script></body></html>`;
    res.writeHead(200, { 'content-type': 'text/html', connection: 'close', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise<void>((resolve) => jsRedirect.listen(0, '127.0.0.1', resolve));
  const jsRedirectPort = (jsRedirect.address() as { port: number }).port;

  const broker = createBrokerServer();
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  const t302 = broker.registerJobToken({
    jobId: 'aria-302',
    role: 'automation-web',
    allowedTools: ['aria_snapshot'],
    workspaceDir,
    webUrl: `http://127.0.0.1:${httpRedirectPort}`,
  });
  const tJs = broker.registerJobToken({
    jobId: 'aria-js',
    role: 'automation-web',
    allowedTools: ['aria_snapshot'],
    workspaceDir,
    webUrl: `http://127.0.0.1:${jsRedirectPort}`,
  });
  try {
    for (const tok of [t302, tJs]) {
      const res = await (await call(base, tok, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'aria_snapshot', arguments: { as: 'guest', route: '/signin' } },
      })).json() as any;
      assert.equal(res.result.isError, true, 'off-origin redirect must return a tool error');
      assert.equal(res.result.structuredContent, undefined, 'off-origin redirect must not return structured snapshot');
      const text = String(res.result.content?.[0]?.text ?? '');
      assert.match(text, /origin mismatch/i);
      assert.doesNotMatch(text, /off origin secret|secret-off-origin/);
    }
  } finally {
    await broker.close();
    await new Promise<void>((resolve) => httpRedirect.close(() => resolve()));
    await new Promise<void>((resolve) => jsRedirect.close(() => resolve()));
    await new Promise<void>((resolve) => target.close(() => resolve()));
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('broker enforces area scope on spec_list, spec_lint, and spec_run and keeps mapping imports in workspace', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('requires macOS Seatbelt');
    return;
  }
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'day3-area-')));
  const workspaceDir = path.join(outer, 'ws');
  fs.mkdirSync(path.join(workspaceDir, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'work', 'cases'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'results'), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, 'e2e', 'web', 'playwright.config.ts'),
    "import { defineConfig } from '@playwright/test'; export default defineConfig({ testDir: '.' });\n",
  );
  // Outside-workspace helper that mapping.ts must ignore
  fs.writeFileSync(
    path.join(outer, 'outside-helper.ts'),
    "export function checkOutside() { expect(1, 'cart-001.1.a').toBe(1); }\n",
  );
  fs.writeFileSync(
    path.join(workspaceDir, 'e2e', 'web', 'cart-001-area.spec.ts'),
    [
      '// case: cart-001',
      '// tickets: [none]',
      '// name: cart spec',
      '// tags: [regression]',
      "import { test, expect } from '@playwright/test';",
      "import { checkOutside } from '../../../outside-helper.ts';",
      "test('cart-001', async () => { checkOutside(); expect(1).toBe(1); });",
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(workspaceDir, 'e2e', 'web', 'checkout-001-other.spec.ts'),
    [
      '// case: checkout-001',
      '// tickets: [none]',
      '// name: checkout spec',
      '// tags: [regression]',
      "import { test, expect } from '@playwright/test';",
      "test('checkout-001', async () => { expect(1).toBe(1); });",
      '',
    ].join('\n'),
  );

  const broker = createBrokerServer();
  const token = broker.registerJobToken({
    jobId: 'area-cart',
    role: 'automation-web',
    area: 'cart',
    allowedTools: ['spec_list', 'spec_lint', 'spec_run'],
    workspaceDir,
  });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Missing area cases file -> spec_list returns empty rather than all workspace specs.
    const emptyList = await (await call(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spec_list', arguments: {} } })).json() as any;
    assert.deepEqual(emptyList.result.structuredContent.specs, []);

    // 2. Write work/cases/cart.json declaring only cart-001.
    fs.writeFileSync(
      path.join(workspaceDir, 'work', 'cases', 'cart.json'),
      JSON.stringify({
        area: 'cart',
        rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'c', expected: 'e' }],
        cases: [{ id: 'cart-001', title: 'Cart', type: 'regression', suite: 'regression', group: 'cart', tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'ui', steps: [{ kind: 'check', action: 'a', expected: 'e', sources: ['PRD §1.1'], items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 't', source: 'PRD §1.1' }] }] }],
        clarifications: [],
      }),
    );

    const scopedList = await (await call(base, token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'spec_list', arguments: {} } })).json() as any;
    assert.deepEqual(scopedList.result.structuredContent.specs.map((s: any) => s.file), ['e2e/web/cart-001-area.spec.ts']);

    const otherLint = await (await call(base, token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'spec_lint', arguments: { files: ['e2e/web/checkout-001-other.spec.ts'] } } })).json() as any;
    assert.equal(otherLint.result.structuredContent.results[0].ok, false);
    assert.equal(otherLint.result.structuredContent.results[0].problems[0].rule, 'area-scope');

    const otherRun = await (await call(base, token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'spec_run', arguments: { flows: ['checkout-001'] } } })).json() as any;
    assert.equal(otherRun.result.isError, true);
    assert.match(otherRun.result.content[0].text, /outside area/i);

    // 3. mapping.ts must not follow relative imports outside workspaceDir.
    const mapped = extractCaseAssertions(path.join(workspaceDir, 'e2e', 'web', 'cart-001-area.spec.ts'), workspaceDir, 'cart-001');
    assert.equal(mapped.byItemId.has('cart-001.1.a'), false);
  } finally {
    await broker.close();
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test('missing test IDs carry case routes, ignore API paths, and collector opens shared routes once', async () => {
  assert.deepEqual(
    extractAppRoutes('Open /signin. Then POST /checkout, GET /cart, POST /cart/items and GET /products and visit #/product/p-1003, //evil.example'),
    ['/product/p-1003', '/signin'],
  );
  const workspaceDir = temp();
  const allCases: any[] = [{
    id: 'cart-001', title: 'Cart screen', type: 'regression', suite: 'regression', group: 'cart', tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'ui',
    steps: [{ kind: 'check', action: 'open #/cart and check POST /cart/items and /api/orders', expected: 'shows cart', route: '/cart', sources: ['S'], items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'cart', source: 'S' }], ui_testids: ['missing-a', 'missing-b'] }],
  }];
  const missing = collectMissingTestIds(allCases, { static: [], dynamic: [] });
  assert.deepEqual(missing, [{ test_id: 'missing-a', cases: ['cart-001'], routes: ['/cart'] }, { test_id: 'missing-b', cases: ['cart-001'], routes: ['/cart'] }]);
  const seen: string[] = [];
  try {
    const out = await defaultPageTextCollector(workspaceDir, [...missing, { test_id: 'unknown', cases: ['cart-001'] }], async (_dir, route, mode) => {
      seen.push(`${route}:${mode}`);
      return `text for ${route}`;
    });
    assert.deepEqual(seen, ['/cart:--signed-in']);
    assert.match(out['missing-a'], /text for \/cart/);
    assert.equal(out.unknown, 'no route known');
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('broker never follows a spec or helper symlink out of the workspace (confused deputy)', async () => {
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'day3-symlink-')));
  const workspaceDir = path.join(outer, 'ws');
  fs.mkdirSync(path.join(workspaceDir, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'work', 'cases'), { recursive: true });
  // A host file outside the workspace that looks like a spec and carries a marker.
  const hostFile = path.join(outer, 'host-secret.ts');
  fs.writeFileSync(hostFile, "// case: cart-001\n// tickets: [none]\n// name: x\n// tags: [regression]\nexpect(page.getByTestId('host-secret-marker'), 'cart-001.1.a');\n");
  fs.symlinkSync(hostFile, path.join(workspaceDir, 'e2e', 'web', 'cart-001-link.spec.ts'));
  // A helper symlink inside the workspace that points at a host helper with an assertion.
  const hostHelper = path.join(outer, 'host-helper.ts');
  fs.writeFileSync(hostHelper, "export function checkOutside() { expect(1, 'cart-001.1.a').toBe(1); }\n");
  fs.symlinkSync(hostHelper, path.join(workspaceDir, 'e2e', 'web', 'helper-link.ts'));
  fs.writeFileSync(
    path.join(workspaceDir, 'e2e', 'web', 'cart-002-real.spec.ts'),
    "// case: cart-002\n// tickets: [none]\n// name: y\n// tags: [regression]\nimport { checkOutside } from './helper-link';\ntest('cart-001', async () => { checkOutside(); });\n",
  );
  const broker = createBrokerServer();
  const token = broker.registerJobToken({ jobId: 'job-link', role: 'automation-web', allowedTools: ['spec_lint', 'spec_list'], workspaceDir });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const lint = await (await call(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spec_lint', arguments: { files: ['e2e/web/cart-001-link.spec.ts'] } } })).json() as any;
    const fileRes = lint.result.structuredContent.results[0];
    assert.equal(fileRes.ok, false);
    assert.deepEqual(fileRes.problems.map((p: any) => p.rule), ['file-exists']);
    assert.doesNotMatch(JSON.stringify(lint), /host-secret-marker/);
    // spec_list skips the symlinked spec before any jail run; only the real spec would be listed.
    const listed = await (await call(base, token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'spec_list', arguments: {} } })).json() as any;
    assert.doesNotMatch(JSON.stringify(listed), /cart-001-link|host-secret-marker/);
    // The assertion scan does not follow the helper symlink to the host file.
    const mapped = extractCaseAssertions(path.join(workspaceDir, 'e2e', 'web', 'cart-002-real.spec.ts'), workspaceDir, 'cart-001');
    assert.equal(mapped.byItemId.has('cart-001.1.a'), false);
  } finally {
    await broker.close();
    fs.rmSync(outer, { recursive: true, force: true });
  }
});
