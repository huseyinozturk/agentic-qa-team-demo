import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  auditorAreaWebFiles,
  buildOpenCodePermissions,
  loadRolesManifest,
  mappingHelperPaths,
  resolveShardReadScope,
  validateRolesManifest,
} from '../roles.ts';
import { buildAuditorPrompt } from '../prompts.ts';
import { createEgressProxy, defaultAllowedHostsForModel } from '../broker/egress-proxy.ts';
import { cleanupIsolatedOpenCodeHome, prepareIsolatedOpenCodeHome } from '../adapters/opencode-home.ts';
import { OpenCodeAdapter } from '../adapters/opencode.ts';
import { isSandboxExecAvailable } from '../adapters/sandbox.ts';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function requestProxy(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let output = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      output += chunk;
      if (output.includes('\r\n\r\n') && request.startsWith('GET ')) {
        socket.end();
        resolve(output);
      }
    });
    socket.once('connect', () => socket.write(request));
    socket.once('error', reject);
    socket.once('close', () => resolve(output));
  });
}

test('Day 4 role manifest removes Bash and limits MCP tools by role', () => {
  const manifest = loadRolesManifest();
  assert.equal(Object.values(manifest.roles).filter((role) => role.tools.includes('Bash')).length, 0);
  assert.deepEqual(manifest.roles['automation-api'].mcp_tools, ['spec_lint', 'spec_list', 'spec_run']);
  assert.deepEqual(manifest.roles['automation-web'].mcp_tools, ['spec_lint', 'spec_list', 'spec_run', 'aria_snapshot']);

  const raw = structuredClone(manifest) as unknown as Record<string, unknown>;
  const roles = raw.roles as Record<string, Record<string, unknown>>;
  roles.watcher.tools = ['Read', 'Bash'];
  assert.equal(validateRolesManifest(raw).errors.some((error) => error.includes('Bash is forbidden for all roles')), true);
  roles.watcher.tools = ['Read'];
  roles['automation-api'].mcp_tools = ['aria_snapshot'];
  assert.equal(validateRolesManifest(raw).errors.some((error) => error.includes('aria_snapshot')), true);

  const permission = buildOpenCodePermissions(manifest.roles['automation-web'], 'cart', {
    url: 'http://127.0.0.1:43111',
    token: 'job-token',
  });
  assert.equal(permission.permission.bash, 'deny');
  assert.equal(permission.permission.skill, 'deny');
  assert.equal(permission.permission.task, 'deny');
  assert.equal(permission.permission.webfetch, 'deny');
  assert.equal(permission.permission['qa-bench_*'], 'deny');
  assert.equal(permission.permission['qa-bench_spec_run'], 'allow');
  assert.equal(permission.permission['qa-bench_aria_snapshot'], 'allow');
  assert.deepEqual(permission.mcp, {
    'qa-bench': {
      type: 'remote',
      url: 'http://127.0.0.1:43111',
      headers: { Authorization: 'Bearer job-token' },
      enabled: true,
    },
  });
  assert.deepEqual(defaultAllowedHostsForModel('anthropic/claude-sonnet'), ['models.opencode.ai', 'api.anthropic.com']);
  assert.deepEqual(defaultAllowedHostsForModel('unknown/vendor-model'), ['models.opencode.ai']);
});

test('EgressProxy enforces host and port allowlists and records JSONL events', async () => {
  const base = tempDir('v2-egress-');
  const auditLog = path.join(base, 'egress.jsonl');
  const upstream = net.createServer((socket) => socket.on('data', (data) => socket.write(data)));
  const events: Array<{ allowed: boolean; host: string; port: number; reason?: string }> = [];
  let proxy: ReturnType<typeof createEgressProxy> | undefined;
  try {
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const address = upstream.address();
    assert.ok(address && typeof address !== 'string');
    proxy = createEgressProxy({
      job: 'egress-job',
      allowedHosts: ['127.0.0.1'],
      allowedPorts: [address.port],
      auditLog,
      onEvent: (entry) => events.push(entry),
    });
    const proxyAddress = await proxy!.listen();

    const tunnel = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(proxyAddress.port, proxyAddress.host);
      let output = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        output += chunk;
        if (output.includes('\r\n\r\n') && output.startsWith('HTTP/1.1 200')) socket.write('probe');
        if (output.includes('probe')) {
          socket.end();
          resolve(output);
        }
      });
      socket.once('connect', () => socket.write(`CONNECT 127.0.0.1:${address.port} HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\n\r\n`));
      socket.once('error', reject);
    });
    assert.match(tunnel, /200 Connection Established/);
    assert.match(tunnel, /probe/);

    const deniedHost = await requestProxy(proxyAddress.port, 'CONNECT evil.example.test:443 HTTP/1.1\r\nHost: evil.example.test:443\r\n\r\n');
    assert.match(deniedHost, /403 Forbidden/);
    const deniedPort = await requestProxy(proxyAddress.port, 'CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:80\r\n\r\n');
    assert.match(deniedPort, /403 Forbidden/);
    const plain = await requestProxy(proxyAddress.port, 'GET http://evil.example.test/ HTTP/1.1\r\nHost: evil.example.test\r\n\r\n');
    assert.match(plain, /403 Forbidden/);

    const entries = fs.readFileSync(auditLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { allowed: boolean; host: string; port: number; reason?: string });
    assert.equal(entries.some((entry) => entry.allowed && entry.host === '127.0.0.1'), true);
    assert.equal(entries.some((entry) => !entry.allowed && entry.host === 'evil.example.test'), true);
    assert.equal(entries.some((entry) => entry.reason === 'plain HTTP proxy forbidden'), true);
  } finally {
    await proxy?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function credentialFixtureDb(base: string): string {
  const source = path.join(base, 'fake-opencode-243.db');
  const db = new DatabaseSync(source);
  db.exec(`
    CREATE TABLE migration (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE account (id TEXT PRIMARY KEY, provider TEXT);
    CREATE TABLE account_state (id TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE control_account (id TEXT PRIMARY KEY, provider TEXT);
    CREATE TABLE credential (
      id text PRIMARY KEY,
      integration_id text,
      label text NOT NULL,
      value text NOT NULL,
      connector_id text,
      method_id text,
      active integer,
      time_created integer NOT NULL,
      time_updated integer NOT NULL
    );
    INSERT INTO migration VALUES (1, 'init');
    INSERT INTO account VALUES ('sub-account', 'opencode-go');
    INSERT INTO account_state VALUES ('sub-state', 'active');
    INSERT INTO control_account VALUES ('sub-control', 'opencode-go');
    INSERT INTO credential VALUES ('sub-credential', 'opencode-go', 'subscription', 'sub-value', NULL, NULL, 1, 1, 1);
    INSERT INTO credential VALUES ('api-credential', 'anthropic', 'api', 'api-value', NULL, NULL, 1, 1, 1);
  `);
  db.close();
  return source;
}

test('filtered credentials never cross role billing boundaries', () => {
  const base = tempDir('v2-credential-filter-');
  const source = credentialFixtureDb(base);
  const manifest = loadRolesManifest();
  const subscription = prepareIsolatedOpenCodeHome({
    controlDir: base,
    jobId: 'subscription',
    attempt: 1,
    sourceDbPath: source,
    role: { model: manifest.roles['automation-web'].model, billing: 'subscription' },
  });
  const api = prepareIsolatedOpenCodeHome({
    controlDir: base,
    jobId: 'api-capped',
    attempt: 1,
    sourceDbPath: source,
    // The live manifest is fully subscription; this literal pins the paid
    // Anthropic credential path the engine must keep supporting.
    role: { model: 'anthropic/claude-sonnet-5-5', billing: 'api-capped' },
  });
  try {
    const subDb = new DatabaseSync(subscription.dbPath, { readOnly: true });
    assert.deepEqual(
      (subDb.prepare('SELECT integration_id FROM credential ORDER BY id').all() as Array<{ integration_id: string }>).map(
        (row) => ({ integration_id: row.integration_id }),
      ),
      [{ integration_id: 'opencode-go' }],
    );
    subDb.close();
    const apiDb = new DatabaseSync(api.dbPath, { readOnly: true });
    assert.deepEqual(
      (apiDb.prepare('SELECT integration_id FROM credential').all() as Array<{ integration_id: string }>).map(
        (row) => ({ integration_id: row.integration_id }),
      ),
      [{ integration_id: 'anthropic' }],
    );
    assert.equal((apiDb.prepare('SELECT COUNT(*) AS count FROM account').get() as { count: number }).count, 0);
    apiDb.close();
  } finally {
    cleanupIsolatedOpenCodeHome(subscription);
    cleanupIsolatedOpenCodeHome(api);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the live subscription auditor receives only opencode-go credentials and zero anthropic rows', () => {
  const base = tempDir('v2-credential-auditor-');
  const source = credentialFixtureDb(base);
  const auditor = loadRolesManifest().roles.auditor;
  assert.equal(auditor.model, 'opencode-go/gpt-6-luna');
  assert.equal(auditor.model_family, 'openai');
  assert.equal(auditor.billing, 'subscription');
  assert.equal(auditor.usd_cap, undefined);
  // Egress follows the model: the subscription auditor reaches only OpenCode hosts.
  assert.deepEqual(defaultAllowedHostsForModel(auditor.model), ['models.opencode.ai', 'opencode.ai', 'api.opencode.ai']);
  assert.equal(defaultAllowedHostsForModel(auditor.model).includes('api.anthropic.com'), false);

  const home = prepareIsolatedOpenCodeHome({
    controlDir: base,
    jobId: 'auditor:cart',
    attempt: 1,
    sourceDbPath: source,
    role: { model: auditor.model, billing: auditor.billing },
  });
  try {
    const db = new DatabaseSync(home.dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT integration_id FROM credential ORDER BY id')
      .all() as Array<{ integration_id: string }>;
    db.close();
    assert.deepEqual(
      rows.map((row) => ({ integration_id: row.integration_id })),
      [{ integration_id: 'opencode-go' }],
    );
    assert.equal(rows.some((row) => row.integration_id === 'anthropic'), false, 'subscription auditor must not receive the paid API credential');
  } finally {
    cleanupIsolatedOpenCodeHome(home);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('auditor prompt and shard scope use only mapped specs and reject escaping symlinks', () => {
  const base = tempDir('v2-scope-');
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(path.join(workspace, 'work', 'mapping'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'e2e', 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, 'work', 'mapping', 'cart.md'),
    'e2e/web/cart-001.spec.ts\n e2e/web/escape-001.spec.ts\n e2e/web/missing-001.spec.ts\n',
  );
  fs.writeFileSync(path.join(workspace, 'e2e', 'web', 'support.ts'), 'export const support = true;\n');
  // The mapped spec imports a local helper, and that helper imports support.ts.
  fs.writeFileSync(
    path.join(workspace, 'e2e', 'web', 'cart-helper.ts'),
    "import { support } from './support';\nexport const cartHelper = support;\n",
  );
  fs.writeFileSync(
    path.join(workspace, 'e2e', 'web', 'cart-001.spec.ts'),
    "import { cartHelper } from './cart-helper';\nimport { escape } from './escape-helper';\ncartHelper; escape;\n",
  );
  fs.writeFileSync(path.join(base, 'outside.spec.ts'), 'outside\n');
  fs.symlinkSync(path.join(base, 'outside.spec.ts'), path.join(workspace, 'e2e', 'web', 'escape-001.spec.ts'));
  fs.writeFileSync(path.join(base, 'outside-helper.ts'), 'export const escape = "host";\n');
  fs.symlinkSync(path.join(base, 'outside-helper.ts'), path.join(workspace, 'e2e', 'web', 'escape-helper.ts'));
  // A symlinked mapping file pointing outside the workspace must be ignored.
  fs.writeFileSync(path.join(base, 'outside-mapping.md'), 'e2e/web/cart-001.spec.ts\n');
  fs.symlinkSync(path.join(base, 'outside-mapping.md'), path.join(workspace, 'work', 'mapping', 'escaped-area.md'));

  const auditor = loadRolesManifest().roles.auditor;
  const scope = resolveShardReadScope(workspace, auditor, { area: 'cart', scope: 'area' });
  assert.deepEqual(scope.mappedSpecs, ['e2e/web/cart-001.spec.ts']);
  // The helper closure follows only workspace-confined imports.
  assert.deepEqual(scope.mappedHelpers, ['e2e/web/cart-helper.ts', 'e2e/web/support.ts']);
  assert.equal(scope.readLiterals.some((file) => file.endsWith('escape-001.spec.ts')), false);
  assert.equal(scope.readLiterals.some((file) => file.endsWith('escape-helper.ts')), false);
  assert.equal(scope.readLiterals.some((file) => file.endsWith('missing-001.spec.ts')), false);
  assert.equal(scope.readLiterals.some((file) => file.endsWith('support.ts')), true);
  const escapedScope = resolveShardReadScope(workspace, auditor, { area: 'escaped-area', scope: 'area' });
  assert.deepEqual(escapedScope.mappedSpecs, []);
  assert.deepEqual(escapedScope.mappedHelpers, []);

  // Auditor permissions without mappedSpecs must not widen read access to all specs.
  const withoutMapped = buildOpenCodePermissions(auditor, 'cart');
  assert.equal((withoutMapped.permission.read as Record<string, string>)['e2e/web/*.spec.ts'], undefined);
  const withMapped = buildOpenCodePermissions(auditor, 'cart', undefined, {
    mappedSpecs: scope.mappedSpecs,
    mappedHelpers: scope.mappedHelpers,
  });
  const readRules = withMapped.permission.read as Record<string, string>;
  assert.equal(readRules['e2e/web/cart-001.spec.ts'], 'allow');
  assert.equal(readRules['e2e/web/cart-helper.ts'], 'allow');
  assert.equal(readRules['e2e/web/support.ts'], 'allow');
  assert.equal(readRules['e2e/web/escape-helper.ts'], undefined);
  assert.equal(readRules['e2e/web/*.spec.ts'], undefined);
  assert.equal(readRules['e2e/web'], undefined);
  assert.equal(readRules['inputs/docs'], 'allow');
  assert.equal(readRules['inputs/docs/**'], 'allow');
  assert.equal(readRules['inputs'], undefined);

  // Analyst gets directory read for declared inputs/docs and inputs/designs, but
  // never parent folders or sibling work/cases files.
  const analyst = loadRolesManifest().roles.analyst;
  const analystRead = buildOpenCodePermissions(analyst, 'cart').permission.read as Record<string, string>;
  assert.equal(analystRead['inputs/docs'], 'allow');
  assert.equal(analystRead['inputs/designs'], 'allow');
  assert.equal(analystRead['inputs'], undefined);
  assert.equal(analystRead['work'], undefined);
  assert.equal(analystRead['work/cases'], undefined);
  assert.equal(analystRead['work/cases/cart.json'], 'allow');

  const prompt = buildAuditorPrompt(auditor, 'work/audit/cart.json', [], 'cart');
  assert.equal(prompt.includes('the specs named in work/mapping/cart.md'), true);
  assert.equal(prompt.includes('e2e/web/support.ts'), true);
  assert.equal(prompt.includes('open referenced e2e/web/ spec/helper files'), true);
  fs.rmSync(base, { recursive: true, force: true });
});

test('auditor helper grants end import cycles, never open another spec, and refuse links in any segment', () => {
  const base = fs.realpathSync(tempDir('v2-helpers-'));
  try {
    const workspace = path.join(base, 'workspace');
    const web = path.join(workspace, 'e2e', 'web');
    const put = (rel: string, text: string): void => {
      fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true });
      fs.writeFileSync(path.join(workspace, rel), text);
    };
    fs.mkdirSync(path.join(workspace, 'work', 'mapping'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'work', 'mapping', 'cart.md'), 'e2e/web/cart-001.spec.ts\n');
    put('e2e/web/support.ts', 'export const support = 1;\n');
    put(
      'e2e/web/cart-001.spec.ts',
      [
        "import { a } from './cycle-a';",
        "import { other } from './checkout-001.spec';",
        "import { linked } from './linked-helper';",
        "import { viaDir } from './linked-dir/inner';",
        "import { idx } from './pages';",
        "import { js } from './plain.js';",
        "import { gone } from './missing-helper';",
        '',
      ].join('\n'),
    );
    // cycle-a -> cycle-b -> cycle-a must end.
    put('e2e/web/cycle-a.ts', "import { b } from './cycle-b';\nexport const a = 1;\n");
    put('e2e/web/cycle-b.ts', "import { a } from './cycle-a';\nimport { support } from './support';\nexport const b = 1;\n");
    // Another area's spec, and a helper that only it imports.
    put('e2e/web/checkout-001.spec.ts', "import { secret } from './checkout-only';\n");
    put('e2e/web/checkout-only.ts', 'export const secret = 1;\n');
    // A link inside e2e/web to another spec, and a linked folder.
    fs.symlinkSync(path.join(web, 'checkout-001.spec.ts'), path.join(web, 'linked-helper.ts'));
    fs.mkdirSync(path.join(base, 'outside-dir'), { recursive: true });
    fs.writeFileSync(path.join(base, 'outside-dir', 'inner.ts'), 'export const viaDir = "host";\n');
    fs.symlinkSync(path.join(base, 'outside-dir'), path.join(web, 'linked-dir'));
    // A folder import resolves to its index file, and './plain.js' loads
    // plain.ts when no plain.js exists (Playwright's kExtLookups).
    put('e2e/web/pages/index.ts', 'export const idx = 1;\n');
    put('e2e/web/plain.ts', 'export const js = 1;\n');

    const helpers = mappingHelperPaths(workspace, ['e2e/web/cart-001.spec.ts']);
    assert.deepEqual(helpers, [
      'e2e/web/cycle-a.ts',
      'e2e/web/cycle-b.ts',
      'e2e/web/pages/index.ts',
      'e2e/web/plain.ts',
      'e2e/web/support.ts',
    ]);
    const auditor = loadRolesManifest().roles.auditor;
    const scope = resolveShardReadScope(workspace, auditor, { area: 'cart', scope: 'area' });
    for (const denied of ['checkout-001.spec.ts', 'checkout-only.ts', 'linked-helper.ts', 'inner.ts']) {
      assert.equal(scope.readLiterals.some((file) => file.endsWith(`${path.sep}${denied}`)), false, `${denied} must stay unreadable`);
    }
    const rules = buildOpenCodePermissions(auditor, 'cart', undefined, scope).permission.read as Record<string, string>;
    assert.equal(rules['e2e/web/checkout-001.spec.ts'], undefined);
    assert.equal(rules['e2e/web/cycle-b.ts'], 'allow');
    // What the gate lets the shard cite is exactly what its jail lets it read.
    assert.deepEqual(auditorAreaWebFiles(workspace, 'cart'), ['e2e/web/cart-001.spec.ts', ...helpers]);

    // Roles with no mapped spec never touch the workspace, even a missing one.
    assert.deepEqual(mappingHelperPaths(path.join(base, 'no-such-workspace'), []), []);
    assert.deepEqual(mappingHelperPaths(path.join(base, 'no-such-workspace'), ['e2e/web/cart-001.spec.ts']), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('auditor shard can create its own output when work/audit/ does not exist yet', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('Seatbelt is only available on macOS');
    return;
  }
  assert.equal(isSandboxExecAvailable(), true, 'sandbox-exec must be available on macOS');
  const base = fs.realpathSync(tempDir('v2-own-output-'));
  const workspace = path.join(base, 'workspace');
  const control = path.join(base, 'control');
  const binDir = path.join(base, 'bin');
  const outside = path.join(base, 'outside');
  for (const dir of [path.join(workspace, 'work', 'mapping'), control, binDir, outside]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'work', 'mapping', 'cart.md'), '| e2e/web/cart-001.spec.ts |\n');
  // The mock writes like a file tool would: create the parent folder, then the file.
  const bin = path.join(binDir, 'mock-opencode');
  fs.writeFileSync(
    bin,
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const write = (rel) => {',
      '  try { const file = path.join(process.cwd(), rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ rel })); return "ok"; }',
      '  catch (error) { return error.code; }',
      '};',
      "const own = write('work/audit/cart.json');",
      "const other = write('work/audit/other.json');",
      "if (!process.env.V2_TEST_NO_TEXT) console.log(JSON.stringify({ type: 'text', part: { text: JSON.stringify({ own, other }) } }));",
    ].join('\n'),
    { mode: 0o755 },
  );
  const auditor = loadRolesManifest().roles.auditor;
  const adapter = new OpenCodeAdapter({ bin, sourceOpenCodeDbPath: path.join(base, 'missing.db'), extraReadSubpaths: [binDir] });
  try {
    const res = await adapter.run({
      jobId: 'auditor:cart',
      role: auditor,
      area: 'cart',
      attempt: 1,
      workspaceDir: workspace,
      controlDir: control,
      outputPath: 'work/audit/cart.json',
      prompt: 'audit',
      contextFiles: [],
      provider: 'opencode',
      model: auditor.model,
    });
    assert.equal(res.status, 'ok', res.error);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workspace, 'work', 'audit', 'cart.json'), 'utf8')), {
      rel: 'work/audit/cart.json',
    });
    assert.equal(fs.existsSync(path.join(workspace, 'work', 'audit', 'other.json')), false);

    // A workspace folder that is a symlink out of the workspace gets no new folder.
    // The mock prints no JSON here, so only the pre-spawn folder step can act.
    fs.rmSync(path.join(workspace, 'work'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(workspace, 'work'));
    process.env.V2_TEST_NO_TEXT = '1';
    const refused = await adapter.run({
      jobId: 'auditor:cart',
      role: auditor,
      area: 'cart',
      attempt: 2,
      workspaceDir: workspace,
      controlDir: control,
      outputPath: 'work/audit/cart.json',
      prompt: 'audit',
      contextFiles: [],
      provider: 'opencode',
      model: auditor.model,
    });
    // The profile refuses a granted path under the link, so the attempt fails
    // closed instead of granting the link's target.
    assert.equal(refused.status, 'error');
    assert.match(refused.error ?? '', /refusing symlink inside workspace sandbox path/);
    assert.equal(fs.existsSync(path.join(outside, 'audit')), false);
  } finally {
    delete process.env.V2_TEST_NO_TEXT;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
