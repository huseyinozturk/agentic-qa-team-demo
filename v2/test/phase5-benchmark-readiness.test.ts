import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ROOT } from '../../control/lib.ts';
import { loadRolesManifest, buildOpenCodePermissions } from '../roles.ts';
import {
  buildOpenCodeSandboxProfile,
  isSandboxExecAvailable,
  SANDBOX_EXEC_BIN,
  OpenCodeAdapter,
  FakeAdapter,
  EMPTY_USAGE,
  prepareIsolatedOpenCodeHome,
  cleanupIsolatedOpenCodeHome,
  resolveCanonicalBin,
  type AdapterRegistry,
  type JobRequest,
} from '../adapters/index.ts';
import { initWorkspace, controlDirFor } from '../orchestrator/workspace.ts';
import { checkAutomationAreaGate } from '../orchestrator/gates.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import type { TestCase } from '../schemas.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('buildOpenCodePermissions enforces least-privilege rules for all OpenCode roles', () => {
  const m = loadRolesManifest();
  const watcher = buildOpenCodePermissions(m.roles['watcher']);
  assert.equal(watcher.permission['*'], 'deny');
  assert.equal(watcher.permission.external_directory, 'deny');
  assert.equal(watcher.permission.bash, 'deny');
  assert.deepEqual(watcher.permission.write, { '*': 'deny', 'work/watch.json': 'allow' });

  const autoApi = buildOpenCodePermissions(m.roles['automation-api'], 'cart');
  assert.equal(autoApi.permission.external_directory, 'deny');
  assert.deepEqual(autoApi.permission.write, {
    '*': 'deny',
    'e2e/web/**': 'allow',
    'work/automation/api-cart.json': 'allow',
    'e2e/web/support.ts': 'deny',
    'e2e/web/playwright.config.ts': 'deny',
    'e2e/web/playwright.config.mjs': 'deny',
    'e2e/web/README.md': 'deny',
  });
  assert.equal(autoApi.permission.bash, 'deny');
  assert.equal(autoApi.permission['qa-bench_*'], 'deny');
  assert.equal(autoApi.permission['qa-bench_spec_lint'], 'allow');
  assert.equal(autoApi.permission['qa-bench_spec_run'], 'allow');

  const autoWeb = buildOpenCodePermissions(m.roles['automation-web'], 'cart');
  assert.equal(autoWeb.permission.external_directory, 'deny');
  assert.equal(autoWeb.permission.bash, 'deny');
  assert.equal(autoWeb.permission['qa-bench_aria_snapshot'], 'allow');
  assert.deepEqual(autoWeb.permission.write, {
    '*': 'deny',
    'e2e/web/**': 'allow',
    'work/automation/web-cart.json': 'allow',
    'e2e/web/support.ts': 'deny',
    'e2e/web/playwright.config.ts': 'deny',
    'e2e/web/playwright.config.mjs': 'deny',
    'e2e/web/README.md': 'deny',
  });

  const triage = buildOpenCodePermissions(m.roles['triage-drafter']);
  assert.equal(triage.permission.bash, 'deny');
  assert.deepEqual(triage.permission.write, { '*': 'deny', 'work/triage.json': 'allow' });

  const auditor = buildOpenCodePermissions(m.roles['auditor'], 'cart');
  assert.equal(auditor.permission.bash, 'deny');
  assert.deepEqual(auditor.permission.write, { '*': 'deny', 'work/audit/cart.json': 'allow' });
  assert.equal((auditor.permission.read as Record<string, string>)['e2e/web/**'], undefined);
});

test('macOS sandbox-exec isolates OpenCode strictly to workspace, closes all $HOME OpenCode dirs, and blocks prior sessions', (t) => {
  if (process.platform !== 'darwin') {
    t.skip('Seatbelt is only available on macOS');
    return;
  }
  assert.equal(isSandboxExecAvailable(), true, 'sandbox-exec must be available on macOS');
  const home = os.homedir();
  const base = fs.realpathSync(tmpDir('v2-sb-proof-'));
  const ws = path.join(base, 'ws');
  const ctrl = path.join(base, 'ws.control');
  const jobTmp = path.join(base, 'job-tmp');
  fs.mkdirSync(path.join(ws, 'inputs'), { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  fs.mkdirSync(jobTmp, { recursive: true });
  fs.writeFileSync(path.join(ws, 'inputs', 'allowed.txt'), 'ok-inside-ws\n');
  fs.writeFileSync(path.join(ctrl, 'secret.json'), '{"hidden":true}\n');

  // Prepare an isolated OpenCode XDG home under controlDir (auth-only copy, 0 sessions)
  const ocHome = prepareIsolatedOpenCodeHome({
    controlDir: ctrl,
    jobId: 'auditor',
    attempt: 1,
    sourceDbPath: path.join(base, 'missing-host.db'),
  });
  const sbFile = path.join(base, 'readonly.sb');
  const sbAutoFile = path.join(base, 'auto.sb');
  const childEnv = {
    ...process.env,
    TMPDIR: jobTmp,
    TEMP: jobTmp,
    TMP: jobTmp,
    XDG_DATA_HOME: ocHome.dataHome,
    XDG_STATE_HOME: ocHome.stateHome,
    XDG_CACHE_HOME: ocHome.cacheHome,
    XDG_CONFIG_HOME: ocHome.configHome,
  };
  try {
    fs.writeFileSync(
      sbFile,
      buildOpenCodeSandboxProfile({
        workspaceDir: ws,
        controlDir: ctrl,
        jobTmpDir: jobTmp,
        opencodeHomeDir: ocHome.rootDir,
        allowNodeModulesAndPlaywright: false,
      }),
    );
    fs.writeFileSync(
      sbAutoFile,
      buildOpenCodeSandboxProfile({
        workspaceDir: ws,
        controlDir: ctrl,
        jobTmpDir: jobTmp,
        opencodeHomeDir: ocHome.rootDir,
        allowNodeModulesAndPlaywright: true,
      }),
    );

    const runInSb = (profile: string, cmd: string, args: string[]) =>
      spawnSync(SANDBOX_EXEC_BIN, ['-f', profile, cmd, ...args], { cwd: ws, env: childEnv, encoding: 'utf8' });

    // 1. Allowed: reading inside workspace
    const okRead = runInSb(sbFile, '/bin/cat', [path.join(ws, 'inputs', 'allowed.txt')]);
    assert.equal(okRead.status, 0);
    assert.equal(okRead.stdout.trim(), 'ok-inside-ws');

    // 2. Denied: reading repository README.md
    const denyRepo = runInSb(sbFile, '/bin/cat', [path.join(ROOT, 'README.md')]);
    assert.notEqual(denyRepo.status, 0);
    assert.match(denyRepo.stderr, /Operation not permitted|Permission denied/i);

    // 3. Denied: reading control folder files outside the job's isolated opencodeHomeDir
    const denyCtrl = runInSb(sbFile, '/bin/cat', [path.join(ctrl, 'secret.json')]);
    assert.notEqual(denyCtrl.status, 0);
    assert.match(denyCtrl.stderr, /Operation not permitted|Permission denied/i);

    // 4. Denied: listing $HOME and ALL $HOME OpenCode dirs (including ~/.local/share/opencode/opencode.db!)
    const denyHome = runInSb(sbFile, '/bin/ls', [home]);
    assert.notEqual(denyHome.status, 0);
    assert.match(denyHome.stderr, /Operation not permitted|Permission denied/i);

    for (const rel of [
      '.local/share/opencode/opencode.db',
      '.local/share/opencode',
      '.config/opencode',
      '.cache/opencode',
      '.local/state/opencode',
      '.opencode',
    ]) {
      const target = path.join(home, rel);
      if (fs.existsSync(target)) {
        const denyOc = runInSb(sbFile, fs.statSync(target).isDirectory() ? '/bin/ls' : '/bin/cat', [target]);
        assert.notEqual(denyOc.status, 0, `expected ${rel} in $HOME to be denied`);
        assert.match(denyOc.stderr, /Operation not permitted|Permission denied/i);
      }
    }

    // 5. Denied: reading ~/qa-v2-benchmark/GUIDE.md if present
    const guidePath = path.join(home, 'qa-v2-benchmark', 'GUIDE.md');
    if (fs.existsSync(guidePath)) {
      const denyGuide = runInSb(sbFile, '/bin/cat', [guidePath]);
      assert.notEqual(denyGuide.status, 0);
      assert.match(denyGuide.stderr, /Operation not permitted|Permission denied/i);
    }

    // 6. Automation profile: allows ONLY repo/node_modules, still denies repo README.md & package.json
    const okNm = runInSb(sbAutoFile, '/bin/cat', [path.join(ROOT, 'node_modules', 'yaml', 'package.json')]);
    assert.equal(okNm.status, 0);
    const denyRepoPkg = runInSb(sbAutoFile, '/bin/cat', [path.join(ROOT, 'package.json')]);
    assert.notEqual(denyRepoPkg.status, 0);
    assert.match(denyRepoPkg.stderr, /Operation not permitted|Permission denied/i);

    // 7. Real opencode binary boots with --standalone inside sandbox-exec with ALL $HOME OpenCode dirs closed (0 model calls)
    const manifest = loadRolesManifest();
    const perms = buildOpenCodePermissions(manifest.roles['auditor']);
    const resolvedOc = resolveCanonicalBin('opencode');
    if (path.isAbsolute(resolvedOc) && fs.existsSync(resolvedOc)) {
      const ocCheck = spawnSync(SANDBOX_EXEC_BIN, ['-f', sbFile, resolvedOc, '--standalone', 'debug', 'agents'], {
        cwd: ws,
        env: { ...childEnv, OPENCODE_CONFIG_CONTENT: JSON.stringify(perms) },
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(ocCheck.status, 0, `opencode inside sandbox failed: ${ocCheck.stderr}`);
      assert.ok(ocCheck.stdout.includes('"external_directory"'), 'OpenCode loaded external_directory permission');
    }
  } finally {
    cleanupIsolatedOpenCodeHome(ocHome);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('isolated OpenCode XDG home copies ONLY credentials and prevents reading any prior session from source DB or sibling jobs', () => {
  const base = fs.realpathSync(tmpDir('v2-oc-session-iso-'));
  const ws = path.join(base, 'ws');
  const ctrl = path.join(base, 'ws.control');
  const jobTmp = path.join(base, 'job-tmp');
  const fakeSrcDb = path.join(base, 'host-opencode.db');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  fs.mkdirSync(jobTmp, { recursive: true });

  // Build a synthetic host OpenCode DB containing BOTH a credential row AND a prior session with canary text
  const src = new DatabaseSync(fakeSrcDb);
  src.exec(`
    CREATE TABLE migration (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE credential (id TEXT PRIMARY KEY, provider TEXT, value TEXT);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, body TEXT);
    INSERT INTO migration VALUES (1, 'init');
    INSERT INTO credential VALUES ('cred-1', 'opencode-go', 'auth-marker');
    INSERT INTO session_v2 VALUES ('sess-old', 'Prior benchmark run');
    INSERT INTO session_message VALUES ('msg-old', 'sess-old', 'PRIOR_SESSION_CANARY_DO_NOT_LEAK');
  `);
  src.close();

  const ocHomeA = prepareIsolatedOpenCodeHome({ controlDir: ctrl, jobId: 'job-a', attempt: 1, sourceDbPath: fakeSrcDb });
  const ocHomeB = prepareIsolatedOpenCodeHome({ controlDir: ctrl, jobId: 'job-b', attempt: 1, sourceDbPath: fakeSrcDb });
  const sbFile = path.join(base, 'job-a.sb');
  try {
    // Plant a session inside job-b's isolated DB to verify job-a cannot read job-b either
    const dbB = new DatabaseSync(ocHomeB.dbPath);
    dbB.exec(`INSERT INTO session_v2 VALUES ('sess-b', 'Sibling job session');`);
    dbB.close();

    // 1. Job A's isolated DB has the copied credential, ZERO prior sessions, and NO canary text
    assert.equal(ocHomeA.copiedCredentialCount, 1);
    const dbA = new DatabaseSync(ocHomeA.dbPath, { readOnly: true });
    assert.equal((dbA.prepare('SELECT COUNT(*) c FROM credential').get() as { c: number }).c, 1);
    assert.equal((dbA.prepare('SELECT COUNT(*) c FROM session_v2').get() as { c: number }).c, 0);
    assert.equal((dbA.prepare('SELECT COUNT(*) c FROM session_message').get() as { c: number }).c, 0);
    dbA.close();
    assert.equal(fs.readFileSync(ocHomeA.dbPath).includes('PRIOR_SESSION_CANARY_DO_NOT_LEAK'), false);

    // 2. Inside macOS sandbox-exec, job A cannot read fakeSrcDb OR job B's opencode.db
    if (process.platform === 'darwin') {
      fs.writeFileSync(
        sbFile,
        buildOpenCodeSandboxProfile({
          workspaceDir: ws,
          controlDir: ctrl,
          jobTmpDir: jobTmp,
          opencodeHomeDir: ocHomeA.rootDir,
          allowNodeModulesAndPlaywright: false,
        }),
      );
      const envA = {
        ...process.env,
        TMPDIR: jobTmp,
        XDG_DATA_HOME: ocHomeA.dataHome,
        XDG_STATE_HOME: ocHomeA.stateHome,
        XDG_CACHE_HOME: ocHomeA.cacheHome,
        XDG_CONFIG_HOME: ocHomeA.configHome,
      };
      const denySrc = spawnSync(SANDBOX_EXEC_BIN, ['-f', sbFile, '/bin/cat', fakeSrcDb], { cwd: ws, env: envA, encoding: 'utf8' });
      assert.notEqual(denySrc.status, 0);
      assert.match(denySrc.stderr, /Operation not permitted|Permission denied/i);

      const denySibling = spawnSync(SANDBOX_EXEC_BIN, ['-f', sbFile, '/bin/cat', ocHomeB.dbPath], { cwd: ws, env: envA, encoding: 'utf8' });
      assert.notEqual(denySibling.status, 0);
      assert.match(denySibling.stderr, /Operation not permitted|Permission denied/i);
    }

    // 3. Cleanup removes the per-job isolated DB completely so credentials never linger in controlDir
    cleanupIsolatedOpenCodeHome(ocHomeA);
    assert.equal(fs.existsSync(ocHomeA.rootDir), false);
  } finally {
    cleanupIsolatedOpenCodeHome(ocHomeA);
    cleanupIsolatedOpenCodeHome(ocHomeB);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('sandbox-exec seals /private/tmp, /private/var/tmp, host TMPDIR, and sibling job temp dirs while allowing only the job own temp dir', (t) => {
  if (process.platform !== 'darwin') {
    t.skip('Seatbelt is only available on macOS');
    return;
  }
  assert.equal(isSandboxExecAvailable(), true, 'sandbox-exec must be available on macOS');
  const hostTmp = fs.realpathSync(os.tmpdir());
  const base = fs.realpathSync(tmpDir('v2-sb-tmpjail-'));
  const ws = path.join(base, 'ws');
  const ctrl = path.join(base, 'ws.control');
  const jobATmp = path.join(base, 'job-a-tmp');
  const jobBTmp = path.join(base, 'job-b-tmp');
  const hostSibling = path.join(hostTmp, `v2-sb-host-probe-${process.pid}-${Date.now()}.txt`);
  const privTmpProbe = `/private/tmp/v2-sb-priv-probe-${process.pid}-${Date.now()}.txt`;
  const varTmpProbe = `/private/var/tmp/v2-sb-vartmp-probe-${process.pid}-${Date.now()}.txt`;

  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  fs.mkdirSync(jobATmp, { recursive: true });
  fs.mkdirSync(jobBTmp, { recursive: true });
  fs.writeFileSync(path.join(jobBTmp, 'other-job.txt'), 'other-job-secret\n');
  fs.writeFileSync(hostSibling, 'host-tmpdir-secret\n');
  fs.writeFileSync(privTmpProbe, 'private-tmp-secret\n');
  fs.writeFileSync(varTmpProbe, 'var-tmp-secret\n');

  const ocHome = prepareIsolatedOpenCodeHome({ controlDir: ctrl, jobId: 'tmp-test', attempt: 1, sourceDbPath: path.join(base, 'nonexistent.db') });
  const sbFile = path.join(base, 'job-a.sb');
  const sbAutoFile = path.join(base, 'job-a-auto.sb');
  const envA = { ...process.env, TMPDIR: jobATmp, TEMP: jobATmp, TMP: jobATmp };
  try {
    fs.writeFileSync(
      sbFile,
      buildOpenCodeSandboxProfile({
        workspaceDir: ws,
        controlDir: ctrl,
        jobTmpDir: jobATmp,
        opencodeHomeDir: ocHome.rootDir,
        allowNodeModulesAndPlaywright: false,
      }),
    );
    fs.writeFileSync(
      sbAutoFile,
      buildOpenCodeSandboxProfile({
        workspaceDir: ws,
        controlDir: ctrl,
        jobTmpDir: jobATmp,
        opencodeHomeDir: ocHome.rootDir,
        allowNodeModulesAndPlaywright: true,
      }),
    );

    const runInSb = (profile: string, cmd: string, args: string[]) =>
      spawnSync(SANDBOX_EXEC_BIN, ['-f', profile, cmd, ...args], { cwd: ws, env: envA, encoding: 'utf8' });

    const denyPrivTmp = runInSb(sbFile, '/bin/cat', [privTmpProbe]);
    assert.notEqual(denyPrivTmp.status, 0);
    assert.match(denyPrivTmp.stderr, /Operation not permitted|Permission denied/i);

    const denyTmpSymlink = runInSb(sbFile, '/bin/cat', [`/tmp/${path.basename(privTmpProbe)}`]);
    assert.notEqual(denyTmpSymlink.status, 0);
    assert.match(denyTmpSymlink.stderr, /Operation not permitted|Permission denied/i);

    const denyListPrivTmp = runInSb(sbFile, '/bin/ls', ['/private/tmp']);
    assert.notEqual(denyListPrivTmp.status, 0);
    assert.match(denyListPrivTmp.stderr, /Operation not permitted|Permission denied/i);

    const denyVarTmp = runInSb(sbFile, '/bin/cat', [varTmpProbe]);
    assert.notEqual(denyVarTmp.status, 0);
    assert.match(denyVarTmp.stderr, /Operation not permitted|Permission denied/i);

    const denyHostTmp = runInSb(sbFile, '/bin/cat', [hostSibling]);
    assert.notEqual(denyHostTmp.status, 0);
    assert.match(denyHostTmp.stderr, /Operation not permitted|Permission denied/i);

    const denyOtherJob = runInSb(sbFile, '/bin/cat', [path.join(jobBTmp, 'other-job.txt')]);
    assert.notEqual(denyOtherJob.status, 0);
    assert.match(denyOtherJob.stderr, /Operation not permitted|Permission denied/i);

    const denyWritePrivTmp = runInSb(sbFile, '/bin/sh', ['-c', `echo x > ${privTmpProbe}.w`]);
    assert.notEqual(denyWritePrivTmp.status, 0);

    const okOwnTmp = runInSb(sbFile, '/bin/sh', ['-c', 'echo isolated-ok > "$TMPDIR/mine.txt" && cat "$TMPDIR/mine.txt"']);
    assert.equal(okOwnTmp.status, 0, okOwnTmp.stderr);
    assert.equal(okOwnTmp.stdout.trim(), 'isolated-ok');

    // Automation profile can still launch headless Playwright Chromium with locked temp + XDG dirs
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(ws, 'node_modules'));
    const pwRes = spawnSync(
      SANDBOX_EXEC_BIN,
      [
        '-f',
        sbAutoFile,
        'node',
        '-e',
        'import("playwright").then(async ({chromium}) => { const b = await chromium.launch({ headless: true }); const p = await b.newPage(); await p.setContent("<h1>ok</h1>"); console.log(await p.textContent("h1")); await b.close(); })',
      ],
      { cwd: ws, env: envA, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(pwRes.status, 0, `Playwright inside locked sandbox failed: ${pwRes.stderr}`);
    assert.equal(pwRes.stdout.trim(), 'ok');
  } finally {
    cleanupIsolatedOpenCodeHome(ocHome);
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(hostSibling, { force: true });
    fs.rmSync(privTmpProbe, { force: true });
    fs.rmSync(`${privTmpProbe}.w`, { force: true });
    fs.rmSync(varTmpProbe, { force: true });
  }
});

test('1-to-1 case item <-> spec assertion gate rejects missing items, comment-only IDs, and unknown IDs, and writes mapping table', () => {
  const ws = tmpDir('v2-mapping-gate-');
  try {
    fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'e2e', 'web', 'my-helpers.ts'),
      `export function checkCode(res: any, expected: number, itemId: string) {
  expect(res.status, itemId).toBe(expected);
}
`,
    );

    const sampleCase: TestCase = {
      id: 'cart-001',
      title: 'Check cart item rules',
      type: 'api',
      suite: 'regression',
      group: 'cart',
      tickets: [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'fails when rule ignored',
      steps: [
        {
          kind: 'setup',
          action: 'Set mode and add item',
          sources: ['API §3.1'],
          items: [{ id: 'cart-001.1.a', kind: 'setup', text: 'Precondition holds', source: 'API §3.1' }],
        },
        {
          kind: 'check',
          action: 'Check response',
          expected: '200 with line count 1',
          sources: ['API §3.1'],
          items: [
            { id: 'cart-001.2.a', kind: 'expectation', text: 'HTTP 200 returned', source: 'API §3.1' },
            { id: 'cart-001.2.b', kind: 'expectation', text: 'line count is 1', source: 'API §3.1' },
          ],
        },
      ],
    };

    const autoPayload = {
      kind: 'api' as const,
      area: 'cart',
      specs: [
        {
          case_id: 'cart-001',
          spec_path: 'e2e/web/cart-001-check.spec.ts',
          state: 'verified' as const,
          evidence: 'passed',
          checked_rules: ['R1'],
        },
      ],
    };

    // 1. Comment-only ID (cart-001.2.b in comment) MUST be rejected as unmapped!
    fs.writeFileSync(
      path.join(ws, 'e2e', 'web', 'cart-001-check.spec.ts'),
      `// case: cart-001
// tickets: [none]
// name: cart
// tags: [regression]
import { checkCode } from './my-helpers.ts';
test('cart', async () => {
  expect(pre, 'cart-001.1.a').toBe(true);
  checkCode(res, 200, 'cart-001.2.a');
  // cart-001.2.b is only a comment, not an assertion!
});
`,
    );
    const missingRes = checkAutomationAreaGate(autoPayload, [sampleCase], ws);
    assert.equal(missingRes.ok, false);
    assert.ok(missingRes.errors.some((e) => e.includes('cart-001.2.b') && e.includes('no assertion line')));

    // 2. Unknown item ID in spec MUST be rejected!
    fs.writeFileSync(
      path.join(ws, 'e2e', 'web', 'cart-001-check.spec.ts'),
      `// case: cart-001
// tickets: [none]
// name: cart
// tags: [regression]
import { checkCode } from './my-helpers.ts';
test('cart', async () => {
  expect(pre, 'cart-001.1.a').toBe(true);
  checkCode(res, 200, 'cart-001.2.a');
  expect(lines.length, 'cart-001.2.b').toBe(1);
  expect(extra, 'cart-001.9.z').toBe(1);
});
`,
    );
    const unknownRes = checkAutomationAreaGate(autoPayload, [sampleCase], ws);
    assert.equal(unknownRes.ok, false);
    assert.ok(unknownRes.errors.some((e) => e.includes('unknown item id "cart-001.9.z"')));

    // 3. Exact 1-to-1 match (direct expect + helper call) PASSES and writes work/mapping/api-cart.json
    fs.writeFileSync(
      path.join(ws, 'e2e', 'web', 'cart-001-check.spec.ts'),
      `// case: cart-001
// tickets: [none]
// name: cart
// tags: [regression]
import { checkCode } from './my-helpers.ts';
test('cart', async () => {
  expect(pre, 'cart-001.1.a').toBe(true);
  checkCode(res, 200, 'cart-001.2.a');
  expect(lines.length, 'cart-001.2.b').toBe(1);
});
`,
    );
    const okRes = checkAutomationAreaGate(autoPayload, [sampleCase], ws);
    assert.equal(okRes.ok, true, okRes.errors.join('; '));

    const mapFile = path.join(ws, 'work', 'mapping', 'api-cart.json');
    assert.equal(fs.existsSync(mapFile), true);
    const table = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
    assert.equal(table.summary.total_items, 3);
    assert.equal(table.summary.mapped_items, 3);
    assert.equal(table.summary.unmapped_items, 0);
    const helperRow = table.rows.find((r: { item_id: string }) => r.item_id === 'cart-001.2.a');
    assert.ok(helperRow.assertions[0].helper_assertions.some((s: string) => s.includes('expect(res.status, itemId).toBe(expected)')));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('OpenCodeAdapter preserves full (>200 char) tool inputs and redacts secrets', async () => {
  const base = tmpDir('v2-fulltrace-');
  const ws = path.join(base, 'ws');
  const ctrl = path.join(base, 'ws.control');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  const longPayload = 'x'.repeat(350) + ' token=supersecretvalue123456';
  try {
    const manifest = loadRolesManifest();
    const binDir = path.join(base, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const mockOc = path.join(binDir, 'mock-oc');
    fs.writeFileSync(
      mockOc,
      `#!/usr/bin/env node
if (!process.env.OPENCODE_CONFIG_CONTENT) { console.error('MISSING_CONFIG'); process.exit(8); }
if (!process.argv.includes('--standalone') || !process.argv.includes('--auto')) { console.error('MISSING_FLAGS'); process.exit(7); }
if (!process.env.XDG_DATA_HOME || !process.env.XDG_DATA_HOME.includes('opencode-runtime')) { console.error('MISSING_XDG'); process.exit(6); }
console.log(JSON.stringify({ type: 'tool_use', part: { tool: 'read', state: { input: { data: ${JSON.stringify(longPayload)} } } } }));
console.log(JSON.stringify({ type: 'text', part: { text: '{"date":"2026-03-09","tickets":[],"chat":[],"quoted_instructions":[]}' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { cost: 0.01, tokens: { input: 100, output: 20 } } }));
`,
      { mode: 0o755 },
    );
    const ocRes = await new OpenCodeAdapter({
      bin: mockOc,
      sourceOpenCodeDbPath: path.join(base, 'none.db'),
      extraReadSubpaths: [binDir],
    }).run({
      jobId: 'o1',
      role: manifest.roles['watcher'],
      attempt: 1,
      workspaceDir: ws,
      controlDir: ctrl,
      outputPath: 'work/watch-o.json',
      prompt: 'test',
      contextFiles: [],
      provider: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
    });
    assert.equal(ocRes.status, 'ok', ocRes.error);
    assert.ok(ocRes.toolTrace[0].input.length > 350, 'OpenCode tool input must not be truncated at 200 chars');
    assert.ok(!ocRes.toolTrace[0].input.includes('supersecretvalue123456'), 'secret must be redacted');
    // Isolated runtime dir must be removed after attempt finishes
    assert.equal(fs.existsSync(path.join(ctrl, 'opencode-runtime')), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('engine archives every attempt (including auditor via OpenCode), automation e2e/web snapshots before retries, consolidated mapping table, and pre-audit snapshot', async () => {
  const base = tmpDir('v2-archive-');
  const ws = path.join(base, 'ws');
  const ctrl = controlDirFor(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
      tickets: Array<{ key: string; status: string; type: string }>;
    };
    const activeKeys = tracker.tickets.filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task').map((t) => t.key);

    let autoWebCalls = 0;
    let auditorCalls = 0;
    const fake = new FakeAdapter((req: JobRequest) => {
      const meta = {
        usage: { ...EMPTY_USAGE('fake'), costUsd: 0.02, turns: 1, durationMs: 250 },
        toolTrace: [{ tool: 'read', input: 'inputs/docs/prd.md '.repeat(20) }],
        denials: req.role.id === 'auditor' ? ['bash: {"command":"ls"} -> Permission denied: bash'] : [],
        rawOutput: `raw-${req.jobId}-attempt-${req.attempt}`,
        provider: req.provider,
        model: req.model,
      };
      if (req.role.id === 'watcher') {
        const wd = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as { changedTickets?: Array<{ key: string }> };
        return { status: 'ok' as const, parsed: { date: '2026-03-09', tickets: (wd.changedTickets ?? []).map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'ok', next_step: 'none' })), chat: [], quoted_instructions: [] }, ...meta };
      }
      if (req.role.id === 'strategist') {
        return {
          status: 'ok' as const,
          parsed: {
            groups: [{ id: 'cart-g', area: 'cart', title: 'Cart', inputs: ['PRD §4.1'], test_types: ['regression'], why: 'cart' }],
            excluded: activeKeys.map((k) => ({ input: k, why: 'test' })),
          },
          ...meta,
        };
      }
      if (req.role.id === 'analyst') {
        return {
          status: 'ok' as const,
          parsed: {
            area: 'cart',
            rules: [{ rule_id: 'R1', source: 'PRD §4.1', condition: 'add item', expected: 'visible under 4 seconds' }],
            cases: [
              {
                id: 'cart-001',
                title: 'Add item fast',
                type: 'regression',
                suite: 'regression',
                group: 'cart-g',
                tickets: [],
                status: 'ready',
                covers_rules: ['R1'],
                can_fail_rationale: 'fails if slow',
                steps: [
                  {
                    kind: 'check',
                    action: 'add item',
                    expected: 'visible under 4 seconds',
                    sources: ['PRD §4.1'],
                    items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'visible under 4 seconds', source: 'PRD §4.1' }],
                  },
                ],
              },
            ],
            clarifications: [],
          },
          ...meta,
        };
      }
      if (req.role.id === 'automation-web') {
        autoWebCalls += 1;
        const specPath = 'e2e/web/cart-001-fast.spec.ts';
        const ms = autoWebCalls === 1 ? 4500 : 4000;
        fs.writeFileSync(path.join(ws, specPath), `// case: cart-001\n// tickets: [none]\n// name: fast\n// tags: [regression]\ntest('fast', async () => { expect(t, 'cart-001.1.a').toBeLessThan(${ms}); });\n`);
        return {
          status: 'ok' as const,
          parsed: { kind: 'web', area: 'cart', specs: [{ case_id: 'cart-001', spec_path: specPath, state: 'verified', evidence: `attempt ${autoWebCalls}`, checked_rules: ['R1'] }] },
          ...meta,
        };
      }
      if (req.role.id === 'auditor') {
        auditorCalls += 1;
        // Confirm compact per-area mapping Markdown AND consolidated mapping exist before auditor runs
        assert.equal(fs.existsSync(path.join(ws, 'work', 'mapping', `${req.area}.md`)), true);
        assert.equal(fs.existsSync(path.join(ws, 'work', 'mapping', 'spec-mapping.json')), true);
        if (auditorCalls === 1) {
          return {
            status: 'ok' as const,
            parsed: {
              auditor_model: req.model,
              verdict: 'flag',
              checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
              disagreements: [
                {
                  id: 'A1',
                  severity: 'medium',
                  category: 'spec-fidelity',
                  // Deliberately not a check item of cart-001: the grounded gate
                  // must reject this attempt before the retry succeeds.
                  target_ref: 'item:cart-001.1.b',
                  evidence_quote: 'visible under 4 seconds',
                  reason: 'bad',
                  suggested_fix: 'none',
                },
              ],
              summary: 'bad',
            },
            ...meta,
          };
        }
        return {
          status: 'ok' as const,
          parsed: {
            auditor_model: req.model,
            verdict: 'agree',
            checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
            disagreements: [],
            summary: 'ok',
          },
          ...meta,
        };
      }
      throw new Error(`unexpected role: ${req.role.id}`);
    });

    const registry: AdapterRegistry = { opencode: fake, fake };
    const suite = async () => [{ caseId: 'cart-001', ok: true }];

    const out = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 1, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(out.status, 'completed');

    const a1Spec = fs.readFileSync(path.join(ctrl, 'attempts', 'automation-web__cart', 'attempt-1', 'e2e-web', 'cart-001-fast.spec.ts'), 'utf8');
    const a2Spec = fs.readFileSync(path.join(ctrl, 'attempts', 'automation-web__cart', 'attempt-2', 'e2e-web', 'cart-001-fast.spec.ts'), 'utf8');
    assert.ok(a1Spec.includes('4500'), 'attempt-1 snapshot must preserve pre-retry weakened spec');
    assert.ok(a2Spec.includes('4000'), 'attempt-2 snapshot must preserve fixed spec');

    // Verify pre-audit snapshot includes consolidated AND per-area mapping tables
    assert.equal(fs.existsSync(path.join(ctrl, 'snapshots', 'pre-audit', 'e2e-web', 'cart-001-fast.spec.ts')), true);
    assert.equal(fs.existsSync(path.join(ctrl, 'snapshots', 'pre-audit', 'work', 'cases', 'cart.json')), true);
    assert.equal(fs.existsSync(path.join(ctrl, 'snapshots', 'pre-audit', 'work', 'mapping', 'spec-mapping.json')), true);
    assert.equal(fs.existsSync(path.join(ctrl, 'snapshots', 'pre-audit', 'work', 'mapping', 'cart.md')), true);

    // Verify merged work/audit.json was generated deterministically from sharded auditor:cart
    assert.equal(fs.existsSync(path.join(ws, 'work', 'audit', 'cart.json')), true);
    assert.equal(fs.existsSync(path.join(ws, 'work', 'audit.json')), true);

    for (const att of ['attempt-1', 'attempt-2']) {
      const dir = path.join(ctrl, 'attempts', 'auditor__cart', att);
      for (const f of ['prompt.txt', 'raw-output.txt', 'tool-trace.json', 'denials.json', 'meta.json', 'output.json']) {
        assert.equal(fs.existsSync(path.join(dir, f)), true, `auditor:cart ${att} missing ${f}`);
      }
    }
    const aud1Meta = JSON.parse(fs.readFileSync(path.join(ctrl, 'attempts', 'auditor__cart', 'attempt-1', 'meta.json'), 'utf8'));
    assert.equal(aud1Meta.outcome, 'gate_rejected');
    assert.equal(aud1Meta.denialCount, 1);
    const aud2Meta = JSON.parse(fs.readFileSync(path.join(ctrl, 'attempts', 'auditor__cart', 'attempt-2', 'meta.json'), 'utf8'));
    assert.equal(aud2Meta.outcome, 'done');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
