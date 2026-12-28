import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { ROOT } from '../../control/lib.ts';
import {
  BwrapBackend,
  buildBwrapArgs,
  buildContainerArgs,
  bwrapEnvironment,
  cleanupTwoNetworks,
  ContainerBackend,
  containerEnvFileText,
  createProxyUnixBridge,
  ensureTwoNetworks,
  jailEnvironment,
  LOOPBACK_LAUNCHER,
  OpenCodeAdapter,
  planContainerCommand,
  runJailContractSuite,
  runSandboxedCommand,
  sandboxProcessHookCount,
  SeatbeltBackend,
  selectSandboxBackend,
  trackSandboxChild,
  type JailSpec,
  type SandboxBackend,
  type SandboxBackendName,
} from '../adapters/index.ts';
import { buildRunnerEnv, runnerCommand, runnerJailSpec } from '../broker/tools.ts';
import { loadRolesManifest } from '../roles.ts';

const BACKEND_MODULE = pathToFileURL(path.join(ROOT, 'v2', 'adapters', 'sandbox-backend.ts')).href;
const required = new Set((process.env.QA_REQUIRE_SANDBOX_BACKENDS ?? '').split(',').map((s) => s.trim()).filter(Boolean));

// A killed process whose parent already exited stays a zombie until PID 1
// reaps it (in a container PID 1 may never do so); a zombie counts as dead.
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'linux') return true;
  try {
    return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, ms = 2_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !processAlive(pid);
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A temp folder a container can mount: Colima and Docker Desktop share only
// $HOME with their VM.
function contractTempDir(prefix: string): string {
  if (process.platform !== 'darwin') return tempDir(`jail-${prefix}`);
  const root = path.join(os.homedir(), '.cache', 'qa-sandbox-contract-tmp');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, prefix));
}

function fixtureJob(base: string): JailSpec {
  const workspaceDir = path.join(base, 'workspace');
  const jobTmpDir = path.join(base, 'job-tmp');
  fs.mkdirSync(path.join(workspaceDir, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(jobTmpDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'declared.txt'), 'declared');
  fs.writeFileSync(path.join(workspaceDir, 'e2e', 'web', 'support.ts'), 'protected');
  return {
    kind: 'runner',
    workspaceDir,
    jobTmpDir,
    controlDir: path.join(base, 'workspace.control'),
    repoRoot: ROOT,
    readSubpaths: [workspaceDir],
    writeSubpaths: [jobTmpDir],
    denyWriteLiterals: [path.join(workspaceDir, 'e2e', 'web', 'support.ts')],
    networkMode: 'none',
    cwd: workspaceDir,
  };
}

// --mount type=bind,source=S,target=T[,readonly] -> {source, target, readonly}
function containerMounts(args: string[]): Array<{ source: string; target: string; readonly: boolean }> {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--mount') continue;
    const fields = Object.fromEntries(args[i + 1].split(',').map((kv) => {
      const [k, ...v] = kv.split('=');
      return [k, v.join('=') || true];
    }));
    out.push({ source: String(fields.source), target: String(fields.target), readonly: fields.readonly === true });
  }
  return out;
}

// --bind/--ro-bind S T -> {flag, source, target, index}
function bwrapBinds(args: string[]): Array<{ flag: string; source: string; target: string; index: number }> {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--bind' || args[i] === '--ro-bind') out.push({ flag: args[i], source: args[i + 1], target: args[i + 2], index: i });
  }
  return out;
}

test('jail environment drops secret-named variables and keeps per-job values', () => {
  const env = jailEnvironment({
    PATH: '/usr/bin',
    HOME: '/job/home',
    // Built like opencode.ts builds it, so the privacy check sees no literal URL.
    HTTPS_PROXY: ['http:', '', 'job:tok@127.0.0.1:9'].join('/'),
    OPENCODE_CONFIG_CONTENT: '{"mcp":{}}',
    QA_V2_JOB: 'job-1',
    GITHUB_TOKEN: 'x',
    NPM_TOKEN: 'x',
    AWS_SECRET_ACCESS_KEY: 'x',
    AWS_SESSION_TOKEN: 'x',
    DEMO_API_KEY: 'x',
    OPENAI_KEY: 'x',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    DB_PASSWORD: 'x',
    GOOGLE_APPLICATION_CREDENTIALS: '/x.json',
    UNSET: undefined,
  });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'HTTPS_PROXY', 'OPENCODE_CONFIG_CONTENT', 'PATH', 'QA_V2_JOB']);
  const file = containerEnvFileText({ PATH: '/host/bin', HOME: '/job/home', GITHUB_TOKEN: 'x', 'BAD-NAME': 'x' });
  assert.equal(file, 'HOME=/job/home\n', 'no PATH (the image owns it), no secrets, no invalid names');
  assert.throws(() => containerEnvFileText({ PROMPT: 'two\nlines' }), /line break/);
});

test('container argv is hardened, has one mount per target, and keeps env values out of argv', () => {
  const base = tempDir('jail-container-argv-');
  try {
    const job = fixtureJob(base);
    const ws = job.workspaceDir;
    const declared = path.join(ws, 'declared.txt');
    const out = path.join(ws, 'out.json');
    const args = buildContainerArgs({
      ...job,
      // jobTmpDir is also a declared write, reads repeat, one file is read and
      // written, and a protected file sits under a writable folder.
      readSubpaths: [ws, ws, path.join(ws, 'e2e')],
      readLiterals: [declared, out],
      writeSubpaths: [job.jobTmpDir, job.jobTmpDir, path.join(ws, 'e2e')],
      writeLiterals: [out],
    }, process.execPath, ['-e', '0'], {
      image: 'node:24-slim',
      containerName: 'contract-unit',
      envFile: '/private/env-file',
      userArgs: ['--user', '1001:118'],
    });
    for (const flag of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--network=none', '--rm', '--init']) {
      assert.ok(args.includes(flag), flag);
    }
    assert.deepEqual(args.slice(args.indexOf('--user'), args.indexOf('--user') + 2), ['--user', '1001:118']);
    assert.deepEqual(args.slice(args.indexOf('--env-file'), args.indexOf('--env-file') + 2), ['--env-file', '/private/env-file']);
    assert.equal(args.includes('-e'), true, 'only the node -e script');
    assert.equal(args.filter((a) => a === '-e').length, 1);
    assert.deepEqual(args.slice(-3), ['node', '-e', '0'], 'host node runs as the image node');

    const mounts = containerMounts(args);
    const targets = mounts.map((m) => m.target);
    assert.equal(new Set(targets).size, targets.length, `duplicate mount targets: ${targets.join(' ')}`);
    const real = (p: string) => path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    const byTarget = new Map(mounts.map((m) => [m.target, m]));
    assert.equal(byTarget.get(real(job.jobTmpDir))?.readonly, false, 'job temp is writable once');
    assert.equal(byTarget.get(real(path.join(ws, 'e2e')))?.readonly, false, 'a write beats a read of the same folder');
    assert.equal(byTarget.get(real(out))?.readonly, false, 'a write beats a read of the same file');
    assert.equal(byTarget.get(real(path.join(ws, 'e2e', 'web', 'support.ts')))?.readonly, true, 'the protected file stays read-only');
    assert.equal(byTarget.get(real(ws))?.readonly, true);
    assert.equal(fs.existsSync(out), false, 'an empty write literal created for the mount is removed again');

    assert.throws(
      () => buildContainerArgs({ ...job, networkMode: 'container-stack', containerNetwork: 'host' }, 'node', []),
      /dedicated internal network/,
    );
    assert.throws(() => buildContainerArgs({ ...job, containerNetwork: 'qa-stack-net' }, 'node', []), /only for the container-\* network modes/);
    const stack = buildContainerArgs({ ...job, networkMode: 'container-stack', containerNetwork: 'qa-stack-net' }, 'node', []);
    assert.ok(stack.includes('--network=qa-stack-net'));

    const socketDir = fs.realpathSync(tempDir('qa-lb-'));
    try {
      const bridged = containerMounts(buildContainerArgs(job, 'node', [], { bridges: [{ port: 4010, socket: path.join(socketDir, '4010.sock') }] }));
      assert.deepEqual(bridged.filter((m) => m.target === socketDir), [{ source: socketDir, target: socketDir, readonly: true }], 'the socket folder is read-only');
    } finally {
      fs.rmSync(socketDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('container runs host commands under /usr/local, but never overlays the image Node tools', () => {
  // Host files as the planner sees them: an npm-global CLI under /usr/local
  // and the host's own Node there.
  const files = new Map([
    ['/usr/local/bin/opencode', '/usr/local/lib/node_modules/opencode-ai/bin/opencode'],
    ['/usr/local/bin/qa-tool', '/usr/local/bin/qa-tool'],
    ['/usr/local/lib/node_modules/@scope/cli/dist/main.js', '/usr/local/lib/node_modules/@scope/cli/dist/main.js'],
    ['/usr/local/lib/node_modules/npm/bin/npm-cli.js', '/usr/local/lib/node_modules/npm/bin/npm-cli.js'],
    ['/usr/local/bin/node', '/usr/local/bin/node'],
  ]);
  const view = { realpath: (p: string) => files.get(p) ?? null };
  assert.deepEqual(planContainerCommand('/usr/local/bin/opencode', { view }), {
    command: '/usr/local/lib/node_modules/opencode-ai/bin/opencode',
    mounts: [{ host: '/usr/local/lib/node_modules/opencode-ai', guests: ['/usr/local/lib/node_modules/opencode-ai'] }],
  }, 'an npm-global CLI runs from its whole package, by its real path');
  assert.deepEqual(planContainerCommand('/usr/local/lib/node_modules/@scope/cli/dist/main.js', { view }).mounts, [
    { host: '/usr/local/lib/node_modules/@scope/cli', guests: ['/usr/local/lib/node_modules/@scope/cli'] },
  ], 'a scoped package is bound whole');
  assert.deepEqual(planContainerCommand('/usr/local/bin/qa-tool', { view }), {
    command: '/usr/local/bin/qa-tool',
    mounts: [{ host: '/usr/local/bin/qa-tool', guests: ['/usr/local/bin/qa-tool'] }],
  }, '/usr/local is not skipped any more');
  for (const tool of ['node', 'npm', 'npx', 'corepack']) {
    assert.deepEqual(planContainerCommand(`/usr/local/bin/${tool}`, { view }), { command: tool, mounts: [] }, `host ${tool} becomes the image's`);
  }
  assert.deepEqual(planContainerCommand('/usr/local/lib/node_modules/npm/bin/npm-cli.js', { view }).mounts, [], "the image's npm package is never overlaid");
  assert.deepEqual(planContainerCommand('/usr/bin/env', { view }), { command: '/usr/bin/env', mounts: [] }, 'base OS commands are the image\'s');
  assert.deepEqual(planContainerCommand('npx', { view }), { command: 'npx', mounts: [] });
  assert.throws(() => planContainerCommand('/usr/local/bin/qa-missing', { view }), /qa-missing in the jail: it does not exist on the host/);

  // The same through buildContainerArgs, with a real npm-global layout on disk.
  const base = tempDir('jail-container-cmd-');
  try {
    const job = fixtureJob(base);
    const { cli, cliReal } = fakeNodePrefix(path.join(base, 'prefix'));
    const args = buildContainerArgs(job, cli, ['--version']);
    const pkg = fs.realpathSync(path.join(base, 'prefix', 'lib', 'node_modules', 'fake-cli'));
    assert.deepEqual(containerMounts(args).filter((m) => m.target === pkg), [{ source: pkg, target: pkg, readonly: true }]);
    assert.deepEqual(args.slice(-2), [fs.realpathSync(cliReal), '--version']);
    assert.deepEqual(buildContainerArgs(job, '/usr/local/bin/node', ['-e', '0']).slice(-3), ['node', '-e', '0']);
    assert.equal(containerMounts(buildContainerArgs(job, '/usr/local/bin/node', [])).some((m) => m.target.startsWith('/usr/local/')), false);
    assert.throws(() => buildContainerArgs(job, '/usr/local/bin/qa-sandbox-missing-tool', []), /does not exist on the host/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('bwrap argv: own network namespace, read-only root, parents before children, lexical and real guest paths', () => {
  const base = tempDir('jail-bwrap-argv-');
  try {
    // The workspace sits under a symlinked folder, like /var -> /private/var.
    const realBase = path.join(base, 'real');
    fs.mkdirSync(realBase);
    fs.symlinkSync(realBase, path.join(base, 'alias'));
    const job = fixtureJob(path.join(base, 'alias'));
    const args = buildBwrapArgs({ ...job, writeSubpaths: [job.jobTmpDir, path.join(job.workspaceDir, 'e2e')] }, process.execPath, ['-e', '0']);
    assert.equal(args[0], '--unshare-all');
    assert.equal(args.includes('--share-net'), false);
    const binds = bwrapBinds(args);
    const remount = args.indexOf('--remount-ro');
    assert.deepEqual(args.slice(remount, remount + 2), ['--remount-ro', '/']);
    assert.ok(binds.every((b) => b.index < remount), 'the root goes read-only after every bind');
    const chdir = args.indexOf('--chdir');
    assert.equal(args[chdir + 1], job.workspaceDir, 'chdir uses the path the caller uses');
    const targets = binds.map((b) => b.target);
    const realWs = fs.realpathSync(job.workspaceDir);
    assert.ok(targets.includes(job.workspaceDir) && targets.includes(realWs), 'both spellings of the workspace exist in the jail');
    const indexOf = (target: string) => binds.find((b) => b.target === target)!.index;
    for (const ws of [job.workspaceDir, realWs]) {
      const e2e = path.join(ws, 'e2e');
      const harness = path.join(ws, 'e2e', 'web', 'support.ts');
      assert.ok(indexOf(ws) < indexOf(e2e) && indexOf(e2e) < indexOf(harness), 'parent before child');
      assert.deepEqual([ws, e2e, harness].map((t) => binds.find((b) => b.target === t)!.flag), ['--ro-bind', '--bind', '--ro-bind']);
    }
    // A protected file under a read-only folder needs no overlay; one outside
    // every mount would only expose it.
    const readOnly = bwrapBinds(buildBwrapArgs(job, process.execPath, []));
    assert.equal(readOnly.some((b) => b.target.endsWith('support.ts')), false);
    assert.throws(() => buildBwrapArgs({ ...job, networkMode: 'container-agent' }, 'node', []), /no "container-agent" network/);

    // The bridge sockets sit in their own host folder, read-only in the jail
    // and outside every writable mount (never in the job's temp folder).
    const socketDir = fs.realpathSync(tempDir('qa-lb-'));
    try {
      const socket = path.join(socketDir, '4010.sock');
      const bridged = buildBwrapArgs({ ...job, networkMode: 'loopback' }, process.execPath, ['-e', '0'], {
        bridges: [{ port: 4010, socket }],
      });
      const tail = bridged.slice(bridged.indexOf('--chdir') + 2);
      assert.deepEqual(tail.slice(1, 4), ['-e', LOOPBACK_LAUNCHER, '--']);
      assert.deepEqual(JSON.parse(tail[4]), [{ port: 4010, socket }]);
      assert.deepEqual(tail.slice(5), [process.execPath, '-e', '0']);
      const socketBinds = bwrapBinds(bridged).filter((b) => b.target === socketDir);
      assert.deepEqual(socketBinds.map((b) => [b.flag, b.source]), [['--ro-bind', socketDir]], 'the socket folder is read-only');
      assert.equal(bridged.some((a) => a.includes('.qa-loopback')), false);
      const writable = bwrapBinds(bridged).filter((b) => b.flag === '--bind').map((b) => b.target);
      assert.equal(writable.some((w) => socketDir === w || socketDir.startsWith(`${w}${path.sep}`)), false, 'no writable mount holds the sockets');
    } finally {
      fs.rmSync(socketDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// A fake Node install: <prefix>/bin/node, the npm package with npm/npx links,
// and an npm-global CLI whose bin entry links into its package.
function fakeNodePrefix(prefix: string): { node: string; cli: string; cliReal: string } {
  const npmDir = path.join(prefix, 'lib', 'node_modules', 'npm');
  const cliDir = path.join(prefix, 'lib', 'node_modules', 'fake-cli');
  for (const dir of [path.join(prefix, 'bin'), path.join(npmDir, 'bin'), path.join(npmDir, 'lib'), path.join(cliDir, 'bin')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const node = path.join(prefix, 'bin', 'node');
  fs.writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(npmDir, 'bin', 'npx-cli.js'), "require('../lib/cli.js')\n");
  fs.writeFileSync(path.join(npmDir, 'bin', 'npm-cli.js'), "require('../lib/cli.js')\n");
  fs.writeFileSync(path.join(npmDir, 'lib', 'cli.js'), '');
  fs.symlinkSync('../lib/node_modules/npm/bin/npx-cli.js', path.join(prefix, 'bin', 'npx'));
  fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(prefix, 'bin', 'npm'));
  const cliReal = path.join(cliDir, 'bin', 'fake-cli.js');
  fs.writeFileSync(cliReal, '#!/usr/bin/env node\n', { mode: 0o755 });
  const cli = path.join(prefix, 'bin', 'fake-cli');
  fs.symlinkSync('../lib/node_modules/fake-cli/bin/fake-cli.js', cli);
  return { node, cli, cliReal };
}

// --symlink TARGET LINK -> {target, link, index}
function bwrapSymlinks(args: string[]): Array<{ target: string; link: string; index: number }> {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--symlink') out.push({ target: args[i + 1], link: args[i + 2], index: i });
  }
  return out;
}

test('bwrap never binds a shared Node prefix such as ~/.local whole, and keeps npx a symlink', () => {
  // The fake home sits outside every temp root and the repository, so only
  // the ~/.local and XDG rules can narrow the mounts.
  const homeRoot = path.join(os.homedir(), '.cache', 'qa-sandbox-contract-tmp');
  fs.mkdirSync(homeRoot, { recursive: true });
  const home = fs.realpathSync(fs.mkdtempSync(path.join(homeRoot, 'node-home-')));
  const base = tempDir('jail-node-prefix-');
  const savedHome = process.env.HOME;
  try {
    const job = fixtureJob(base);
    const local = path.join(home, '.local');
    const { node, cli, cliReal } = fakeNodePrefix(local);
    const opencodeData = path.join(local, 'share', 'opencode');
    fs.mkdirSync(opencodeData, { recursive: true });
    fs.writeFileSync(path.join(opencodeData, 'opencode.db'), 'auth');
    const nvmPrefix = path.join(home, '.nvm', 'versions', 'node', 'v24.0.0');
    const nvm = fakeNodePrefix(nvmPrefix);
    process.env.HOME = home;
    assert.equal(os.homedir(), home);

    const socketDir = fs.realpathSync(tempDir('qa-lb-'));
    try {
      const bridges = [{ port: 4010, socket: path.join(socketDir, '4010.sock') }];
      for (const cmd of [node, cli]) {
        const args = buildBwrapArgs(job, cmd, ['-e', '0'], { nodePath: node, bridges });
        const binds = bwrapBinds(args);
        for (const b of binds) {
          for (const p of [b.source, b.target]) {
            assert.notEqual(p, local, `${cmd}: ~/.local is never bound whole`);
            assert.equal(opencodeData.startsWith(`${p}${path.sep}`) || p === opencodeData, false, `${cmd}: ${p} would expose ~/.local/share/opencode`);
          }
        }
        const ro = (p: string) => binds.some((b) => b.flag === '--ro-bind' && b.source === p && b.target === p);
        assert.ok(ro(node), 'node itself is bound');
        assert.ok(ro(path.join(local, 'lib', 'node_modules', 'npm')), 'the npm package is bound');
        // Only Node's links: on Linux /bin, /lib and /sbin are links too.
        const links = bwrapSymlinks(args).filter((l) => l.link.startsWith(`${home}${path.sep}`));
        const remount = args.indexOf('--remount-ro');
        assert.deepEqual(
          links.map((l) => [l.target, l.link]).sort(),
          [
            ['../lib/node_modules/npm/bin/npm-cli.js', path.join(local, 'bin', 'npm')],
            ['../lib/node_modules/npm/bin/npx-cli.js', path.join(local, 'bin', 'npx')],
          ],
          'npm and npx stay symlinks, so npx-cli.js finds ../lib/cli.js',
        );
        assert.ok(links.every((l) => l.index < remount), 'links are made before the root goes read-only');
        if (cmd === cli) {
          assert.ok(ro(path.join(local, 'lib', 'node_modules', 'fake-cli')), "the CLI's own package is bound");
          assert.deepEqual(args.slice(-3), [cliReal, '-e', '0'], 'the CLI runs by its real path inside its package');
        }
      }
    } finally {
      fs.rmSync(socketDir, { recursive: true, force: true });
    }

    // An isolated single-version prefix (nvm) is still bound whole.
    const whole = bwrapBinds(buildBwrapArgs(job, nvm.node, [], { nodePath: nvm.node }));
    assert.ok(whole.some((b) => b.flag === '--ro-bind' && b.source === nvmPrefix), 'an nvm prefix is bound whole');
    assert.equal(bwrapSymlinks(buildBwrapArgs(job, nvm.node, [], { nodePath: nvm.node })).some((l) => l.link.startsWith(`${home}${path.sep}`)), false);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('bwrap puts the bin folder of the Node it runs first on PATH', () => {
  const env = bwrapEnvironment({ PATH: ['/usr/bin', '/opt/node/bin', '/bin'].join(path.delimiter), GITHUB_TOKEN: 'x', HOME: '/job' }, '/opt/node/bin');
  assert.equal(env.PATH, ['/opt/node/bin', '/usr/bin', '/bin'].join(path.delimiter), 'a distro npx in /usr/bin does not win');
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.HOME, '/job');
  assert.equal(bwrapEnvironment({ PATH: '/usr/bin' }, null).PATH, '/usr/bin', 'no Node in the jail, PATH unchanged');
  assert.equal(bwrapEnvironment({}, '/opt/node/bin').PATH, '/opt/node/bin');
});

test('runner env points Playwright at the host browser cache only when it exists, and keeps a set value', () => {
  const home = fs.realpathSync(tempDir('jail-pw-home-'));
  const saved = { HOME: process.env.HOME, PW: process.env.PLAYWRIGHT_BROWSERS_PATH };
  try {
    process.env.HOME = home;
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    assert.equal(buildRunnerEnv('/ws', '/job').PLAYWRIGHT_BROWSERS_PATH, undefined, 'no cache folder, no fallback');
    const cache = process.platform === 'darwin'
      ? path.join(home, 'Library', 'Caches', 'ms-playwright')
      : path.join(home, '.cache', 'ms-playwright');
    fs.mkdirSync(cache, { recursive: true });
    assert.equal(buildRunnerEnv('/ws', '/job').PLAYWRIGHT_BROWSERS_PATH, cache);
    process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
    assert.equal(buildRunnerEnv('/ws', '/job').PLAYWRIGHT_BROWSERS_PATH, '0', "an explicit '0' is kept");
    const spec = runnerJailSpec('/ws', '/job', buildRunnerEnv('/ws', '/job'));
    assert.equal(spec.extraReadSubpaths?.includes('0'), false, "'0' is not mounted as a folder");
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    if (saved.PW === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = saved.PW;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('mount policy binds repository paths under $HOME and refuses grants that expose protected roots', () => {
  const base = tempDir('jail-policy-');
  try {
    const job = fixtureJob(base);
    // Regression: the repository usually sits under $HOME (macOS, GitHub's
    // /home/runner/work), and its runner code and node_modules were dropped.
    const runnerJob = { ...job, extraReadSubpaths: [path.join(ROOT, 'runner'), path.join(ROOT, 'node_modules')] };
    for (const args of [buildBwrapArgs(runnerJob, process.execPath, []), buildContainerArgs(runnerJob, process.execPath, [])]) {
      const text = args.join('\n');
      assert.ok(text.includes(fs.realpathSync(path.join(ROOT, 'runner'))), 'runner code is mounted');
      assert.ok(text.includes(fs.realpathSync(path.join(ROOT, 'node_modules'))), 'node_modules is mounted');
    }
    fs.mkdirSync(job.controlDir!, { recursive: true });
    fs.writeFileSync(path.join(job.controlDir!, 'state.json'), '{}');
    const refusals: Array<[string, RegExp]> = [
      ['/', /host root/],
      [os.homedir(), /\$HOME/],
      [os.tmpdir(), /shared temp root/],
      [ROOT, /repository root/],
      [base, /expose/],
      [path.join(job.controlDir!, 'state.json'), /control folder/],
      [path.join(os.homedir(), '.ssh'), /inside \$HOME/],
    ];
    for (const [grant, why] of refusals) {
      for (const build of [buildBwrapArgs, buildContainerArgs]) {
        assert.throws(() => build({ ...job, extraReadSubpaths: [grant] }, 'node', []), why, `${build.name} ${grant}`);
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('container and bwrap argv reject workspace symlink escapes', () => {
  const base = tempDir('jail-symlink-');
  try {
    const job = fixtureJob(base);
    const outside = path.join(base, 'outside.txt');
    fs.writeFileSync(outside, 'outside');
    fs.symlinkSync(outside, path.join(job.workspaceDir, 'escape.txt'));
    assert.throws(() => buildBwrapArgs({ ...job, readSubpaths: ['escape.txt'] }, 'node', []), /symlink|outside workspace/);
    assert.throws(() => buildContainerArgs({ ...job, readSubpaths: ['escape.txt'] }, 'node', []), /symlink|outside workspace/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function listenPong(): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.end('pong'));
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

test('UNIX proxy bridge forwards bytes and closes its socket', async () => {
  const base = tempDir('jail-proxy-');
  const socketPath = path.join(base, 'proxy.sock');
  const target = net.createServer((socket) => socket.on('data', (data) => socket.write(Buffer.from(`echo:${data}`))));
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', () => resolve()));
  const address = target.address() as net.AddressInfo;
  const bridge = createProxyUnixBridge('127.0.0.1', address.port, socketPath);
  try {
    assert.equal(fs.existsSync(socketPath), true, 'the socket exists before the jailed launcher starts');
    await bridge.ready;
    const response = await new Promise<string>((resolve, reject) => {
      const client = net.createConnection(socketPath);
      client.on('error', reject);
      client.on('data', (data) => {
        resolve(String(data));
        client.end();
      });
      client.write('bytes');
    });
    assert.equal(response, 'echo:bytes');
  } finally {
    await bridge.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
    assert.equal(fs.existsSync(socketPath), false);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('loopback launcher serves a declared port through the UNIX bridge and passes the exit code through', async () => {
  const base = tempDir('jail-launcher-');
  const target = await listenPong();
  const socket = path.join(base, 'p.sock');
  const bridge = createProxyUnixBridge('127.0.0.1', (target.address() as net.AddressInfo).port, socket);
  try {
    // On the host the launcher cannot reuse the target's port; inside a jail
    // it listens on the same number in its own network namespace.
    const port = await freePort();
    const client = 'const s=require("node:net").connect(Number(process.argv[1]),"127.0.0.1");let d="";s.on("data",c=>d+=c);s.on("end",()=>{console.log(d);process.exit(7)});s.on("error",e=>{console.log(e.code);process.exit(1)})';
    const res = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, ['-e', LOOPBACK_LAUNCHER, '--', JSON.stringify([{ port, socket }]), process.execPath, '-e', client, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(res.out.trim(), 'pong');
    assert.equal(res.code, 7);
  } finally {
    await bridge.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// Runs a client script in a child process behind LOOPBACK_LAUNCHER, which
// relays its port through createProxyUnixBridge to `upstream`: both relays,
// as in a jail. The client gets the launcher's port as argv[1].
async function throughBothRelays(
  upstream: net.Server,
  client: string,
  during?: (bridge: ReturnType<typeof createProxyUnixBridge>) => Promise<void>,
): Promise<{ code: number | null; out: string }> {
  const base = tempDir('jail-relay-');
  const socket = path.join(base, 'r.sock');
  const bridge = createProxyUnixBridge('127.0.0.1', (upstream.address() as net.AddressInfo).port, socket);
  try {
    await bridge.ready;
    const port = await freePort();
    const child = spawn(process.execPath, ['-e', LOOPBACK_LAUNCHER, '--', JSON.stringify([{ port, socket }]), process.execPath, '-e', client, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    const closed = new Promise<{ code: number | null; out: string }>((resolve) => child.on('close', (code) => resolve({ code, out })));
    try {
      if (during) await during(bridge);
      return await closed;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  } finally {
    await bridge.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function listenWith(handler: (socket: net.Socket) => void, opts: net.ServerOpts = {}): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer(opts, handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('loopback relays deliver a 2 MiB reply in full to a reader that pauses', async () => {
  const size = 2 * 1024 * 1024;
  const upstream = await listenWith((socket) => socket.end(Buffer.alloc(size, 7)));
  try {
    // The reader stalls for 300 ms, so the reply backs up in both relays
    // while upstream has already closed its side.
    const client = 'const s=require("node:net").connect(Number(process.argv[1]),"127.0.0.1");s.pause();setTimeout(()=>s.resume(),300);let n=0;s.on("data",c=>{n+=c.length});s.on("end",()=>{console.log(n);process.exit(0)});s.on("error",e=>{console.log(e.code);process.exit(1)})';
    const res = await throughBothRelays(upstream, client);
    assert.equal(res.out.trim(), String(size));
    assert.equal(res.code, 0);
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('loopback relays keep a half-closed request open for the whole reply', async () => {
  // Upstream answers only after the client ended its request (HTTP/1.0 style).
  const upstream = await listenWith((socket) => {
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('end', () => socket.end(`reply:${Buffer.concat(chunks).toString()}:${'x'.repeat(100_000)}`));
  }, { allowHalfOpen: true });
  try {
    const client = 'const s=require("node:net").connect({port:Number(process.argv[1]),host:"127.0.0.1",allowHalfOpen:true});s.end("request");let d="";s.setEncoding("utf8");s.on("data",c=>{d+=c});s.on("end",()=>{console.log(d.slice(0,14)+" "+d.length);process.exit(0)});s.on("error",e=>{console.log(e.code);process.exit(1)})';
    const res = await throughBothRelays(upstream, client);
    assert.equal(res.out.trim(), `reply:request: ${'reply:request:'.length + 100_000}`);
    assert.equal(res.code, 0);
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('closing a bridge does not wait for an upstream that never closes', async () => {
  const held: net.Socket[] = [];
  let connected!: () => void;
  const reached = new Promise<void>((resolve) => { connected = resolve; });
  const upstream = await listenWith((socket) => { held.push(socket); connected(); });
  try {
    const client = 'const s=require("node:net").connect(Number(process.argv[1]),"127.0.0.1");s.write("hold");s.on("data",()=>{});s.on("close",()=>{console.log("closed");process.exit(0)});s.on("error",()=>{console.log("closed");process.exit(0)})';
    const res = await throughBothRelays(upstream, client, async (bridge) => {
      await reached;
      const started = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        bridge.close().then(() => 'closed'),
        new Promise<string>((resolve) => { timer = setTimeout(() => resolve('timeout'), 2_000); }),
      ]);
      clearTimeout(timer);
      assert.equal(outcome, 'closed', 'close() resolved');
      assert.ok(Date.now() - started < 1_000, `close() took ${Date.now() - started} ms`);
    });
    assert.equal(res.out.trim(), 'closed', 'the jailed client sees the connection end');
  } finally {
    for (const socket of held) socket.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('closing a bridge never throws, even when its socket folder is already gone', async () => {
  const base = tempDir('jail-bridge-gone-');
  const socket = path.join(base, 'sub', 'p.sock');
  fs.mkdirSync(path.dirname(socket));
  const bridge = createProxyUnixBridge('127.0.0.1', 9, socket);
  await bridge.ready;
  fs.rmSync(base, { recursive: true, force: true });
  await bridge.close();
  bridge.closeSync();
  // The folder replaced by a file: unlinking the socket fails with ENOTDIR.
  const second = path.join(tempDir('jail-bridge-file-'), 'dir');
  fs.mkdirSync(second);
  const other = createProxyUnixBridge('127.0.0.1', 9, path.join(second, 'p.sock'));
  await other.ready;
  fs.rmSync(second, { recursive: true, force: true });
  fs.writeFileSync(second, 'not a folder');
  await other.close();
  fs.rmSync(path.dirname(second), { recursive: true, force: true });
});

// A stand-in `docker` CLI for the network check: `info` answers, `network
// inspect` prints what the state file says (or fails when it is empty), and
// `run` exits 0.
function fakeDockerCli(dir: string, state: string): void {
  fs.writeFileSync(path.join(dir, 'docker'), [
    '#!/bin/sh',
    'case "$1" in',
    '  info) echo \'["name=seccomp"]\' ;;',
    `  network) s=$(cat '${state}'); [ -n "$s" ] || { echo "no such network" >&2; exit 1; }; echo "$s" ;;`,
    '  *) exit 0 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });
}

test('container-* jobs check at every spawn that their network is internal, and refuse otherwise', async () => {
  const base = tempDir('jail-net-check-');
  const binDir = path.join(base, 'bin');
  fs.mkdirSync(binDir);
  const state = path.join(base, 'inspect.json');
  fakeDockerCli(binDir, state);
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ''}`;
  try {
    const backend = new ContainerBackend({ runtime: 'docker' });
    assert.equal(backend.containerRuntime, 'docker');
    const job: JailSpec = { ...fixtureJob(base), networkMode: 'container-stack', containerNetwork: 'qa-stack-net' };
    const run = () => runSandboxedCommand(backend, job, 'node', ['-e', '0'], {}, { timeoutMs: 10_000 });

    fs.writeFileSync(state, JSON.stringify([{ Name: 'qa-stack-net', Internal: true }]));
    assert.equal((await run()).status, 0, 'Docker spelling, internal: runs');
    fs.writeFileSync(state, JSON.stringify([{ name: 'qa-stack-net', internal: true }]));
    assert.equal((await run()).status, 0, 'Podman spelling, internal: runs');

    // The same name, now a network with a route out: refused, not cached.
    fs.writeFileSync(state, JSON.stringify([{ Name: 'qa-stack-net', Internal: false }]));
    const open = await run();
    assert.equal(open.status, null);
    assert.match(open.stderr, /is not an internal network/);
    fs.writeFileSync(state, JSON.stringify([{ Name: 'qa-stack-net' }]));
    assert.match((await run()).stderr, /is not an internal network/, 'no flag at all is refused too');
    fs.writeFileSync(state, '');
    assert.match((await run()).stderr, /cannot inspect container network "qa-stack-net"/, 'a failed inspect refuses');
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

class DirectNodeBackend implements SandboxBackend {
  readonly name = 'bwrap' as const;
  readonly events: string[] = [];
  private readonly teardown: boolean;
  constructor(teardown = false) {
    this.teardown = teardown;
  }
  isAvailable(): boolean { return true; }
  spawn(_job: JailSpec, _cmd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (this.teardown) {
      trackSandboxChild(child, {
        stop: (signal) => { this.events.push(`stop:${signal}`); },
        afterClose: async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          this.events.push('afterClose');
        },
      });
    }
    return child;
  }
  async selfTest(): Promise<void> {}
}

const noOpJob = (): JailSpec => ({ kind: 'runner', workspaceDir: process.cwd(), jobTmpDir: os.tmpdir() });

test('sandbox timeout sends SIGTERM first and captures graceful cleanup', async () => {
  const result = await runSandboxedCommand(
    new DirectNodeBackend(),
    noOpJob(),
    process.execPath,
    ['-e', 'process.on("SIGTERM",()=>{console.log("got-sigterm");process.exit(0)});setInterval(()=>{},1000)'],
    process.env,
    { timeoutMs: 100, graceMs: 200 },
  );
  assert.equal(result.timedOut, true);
  assert.equal(result.timedOutBy, 'wall');
  assert.match(result.stdout, /got-sigterm/);
});

test('sandbox idleTimeoutMs cuts silent stalled commands before wall timeoutMs', async () => {
  const started = Date.now();
  const result = await runSandboxedCommand(
    new DirectNodeBackend(),
    noOpJob(),
    process.execPath,
    ['-e', 'setInterval(()=>{},1000)'],
    process.env,
    { timeoutMs: 5_000, idleTimeoutMs: 120, graceMs: 200 },
  );
  assert.equal(result.timedOut, true);
  assert.equal(result.timedOutBy, 'idle');
  assert.ok(Date.now() - started < 2_500, 'idle watchdog cut the stall well before wall timeoutMs');
});

test('sandbox idleTimeoutMs resets on stdout activity and lets active commands finish', async () => {
  const result = await runSandboxedCommand(
    new DirectNodeBackend(),
    noOpJob(),
    process.execPath,
    ['-e', 'let n=0;const iv=setInterval(()=>{console.log("tick-"+(++n));if(n>=4){clearInterval(iv);}},60)'],
    process.env,
    { timeoutMs: 5_000, idleTimeoutMs: 160, graceMs: 200 },
  );
  assert.equal(result.timedOut, false);
  assert.equal(result.timedOutBy, undefined);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /tick-4/);
});

test('sandbox timeout escalates to a process-group SIGKILL including grandchildren', async () => {
  const result = await runSandboxedCommand(
    new DirectNodeBackend(),
    noOpJob(),
    process.execPath,
    ['-e', 'const {spawn}=require("node:child_process");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});console.log(c.pid);process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
    process.env,
    { timeoutMs: 100, graceMs: 200 },
  );
  assert.equal(result.timedOut, true);
  const grandchildPid = Number(result.stdout.trim().split(/\s+/).at(-1));
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  assert.equal(await waitForExit(grandchildPid), true, 'the grandchild is gone');
});

test('a host process that exits on SIGTERM still gets its leftovers removed before the result resolves', async () => {
  // Models a container CLI that exits on SIGTERM while its container runs on:
  // the backend's afterClose (docker rm -f) must run, and run first.
  const backend = new DirectNodeBackend(true);
  assert.equal(sandboxProcessHookCount(), 0, 'no process hooks while no jail runs');
  const pending = runSandboxedCommand(backend, noOpJob(), process.execPath, ['-e', 'setInterval(()=>{},1000)'], process.env, { timeoutMs: 100, graceMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sandboxProcessHookCount(), 4, 'SIGINT, SIGTERM, SIGHUP and exit hooks while a jail runs');
  const result = await pending;
  backend.events.push('resolved');
  assert.equal(result.timedOut, true);
  assert.deepEqual(backend.events, ['stop:SIGTERM', 'afterClose', 'resolved']);
  assert.equal(sandboxProcessHookCount(), 0, 'hooks are removed once the last jail settled');
});

// Runs a host process that imports this module, starts a tracked jail, then
// receives SIGTERM. Returns how the host ended and whether the jail survived.
async function signalScenario(withHostHandler: boolean): Promise<{ code: number | null; signal: string | null; out: string; jailAlive: boolean }> {
  const script = `
    const { trackSandboxChild } = await import(${JSON.stringify(BACKEND_MODULE)});
    const { spawn } = await import('node:child_process');
    const jail = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    trackSandboxChild(jail);
    console.log('jail ' + jail.pid);
    ${withHostHandler ? "process.on('SIGTERM', () => { console.log('host handler ran'); setTimeout(() => process.exit(0), 100); });" : ''}
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 200);
    setInterval(() => {}, 1000);
  `;
  const res = await new Promise<{ code: number | null; signal: string | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', (code, signal) => resolve({ code, signal, out }));
  });
  const jailPid = Number(res.out.match(/jail (\d+)/)?.[1]);
  assert.ok(jailPid > 0, res.out);
  const jailAlive = !(await waitForExit(jailPid));
  if (jailAlive) process.kill(jailPid, 'SIGKILL');
  return { ...res, jailAlive };
}

test('signal hooks stop jails without taking over the host process shutdown', async () => {
  const owned = await signalScenario(true);
  assert.match(owned.out, /host handler ran/);
  assert.equal(owned.code, 0, 'the host handler decides the exit code, not this module');
  assert.equal(owned.jailAlive, false, 'the jail is stopped');

  const sole = await signalScenario(false);
  assert.equal(sole.signal, 'SIGTERM', 'without other listeners the default behaviour stays: death by the signal');
  assert.equal(sole.jailAlive, false, 'a jail that ignores SIGTERM is killed');
});

test('selectSandboxBackend probes once per process and refuses unknown names', () => {
  assert.throws(() => selectSandboxBackend('chroot' as never), /unknown sandbox backend/);
  if (process.platform !== 'darwin') return;
  const first = selectSandboxBackend();
  assert.ok(first instanceof SeatbeltBackend);
  assert.equal(selectSandboxBackend(), first);
});

test('live Seatbelt contract suite passes on macOS', async (t) => {
  const backend = new SeatbeltBackend();
  if (process.platform !== 'darwin' || !backend.isAvailable()) {
    t.skip('Seatbelt is unavailable on this host');
    return;
  }
  await runJailContractSuite(backend);
});

test('live bwrap contract suite passes on Linux', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('bwrap runs on Linux only');
    return;
  }
  const backend = new BwrapBackend();
  if (!backend.isAvailable()) {
    if (required.has('bwrap')) assert.fail(`bwrap is required but unavailable: ${backend.unavailableReason}`);
    t.skip(`bwrap is unavailable: ${backend.unavailableReason}`);
    return;
  }
  await runJailContractSuite(backend);
});

function containerBackendOrSkip(t: { skip: (message: string) => void }): ContainerBackend | null {
  // Opt-in first: a local npm test never waits on a stopped Docker daemon.
  if (process.env.CI !== 'true' && process.env.QA_RUN_LINUX_CONTRACT !== '1' && !required.has('container')) {
    t.skip('live container validation is opt-in outside CI (QA_RUN_LINUX_CONTRACT=1)');
    return null;
  }
  const backend = new ContainerBackend();
  const runtime = backend.containerRuntime;
  if (!runtime) {
    if (required.has('container')) assert.fail('a container runtime is required but unavailable');
    t.skip('Docker or Podman is unavailable');
    return null;
  }
  try {
    execFileSync(runtime, ['image', 'inspect', backend.image], { stdio: 'ignore', timeout: 15_000 });
  } catch {
    if (required.has('container')) assert.fail(`container image ${backend.image} is required but not present`);
    t.skip(`container image ${backend.image} is not present`);
    return null;
  }
  return backend;
}

test('live container contract suite passes', async (t) => {
  const backend = containerBackendOrSkip(t);
  if (!backend) return;
  await runJailContractSuite(backend);
});

test('live container timeout removes the container even when it ignores SIGTERM', async (t) => {
  const backend = containerBackendOrSkip(t);
  if (!backend) return;
  const runtime = backend.containerRuntime!;
  const base = contractTempDir('timeout-');
  const prefix = `qa-sandbox-${process.pid}-`;
  try {
    const job = fixtureJob(base);
    const result = await runSandboxedCommand(backend, job, process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], {}, {
      timeoutMs: 1_500,
      graceMs: 500,
    });
    assert.equal(result.timedOut, true);
    const left = execFileSync(runtime, ['ps', '-a', '--filter', `name=${prefix}`, '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 15_000 }).trim();
    assert.equal(left, '', `containers left behind: ${left}`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('live two-network topology: both networks are internal and removed again', async (t) => {
  const backend = containerBackendOrSkip(t);
  if (!backend) return;
  const runtime = backend.containerRuntime!;
  const networks = ensureTwoNetworks(runtime, `qa-contract-${process.pid}`);
  const base = contractTempDir('two-network-');
  try {
    for (const name of [networks.stackNetwork, networks.agentNetwork]) {
      const inspect = JSON.parse(execFileSync(runtime, ['network', 'inspect', name], { encoding: 'utf8', timeout: 15_000 })) as Array<{ Internal?: boolean; internal?: boolean }>;
      assert.equal(inspect[0]?.Internal ?? inspect[0]?.internal, true, `${name} has no route out`);
    }
    // A job on the stack network cannot reach an external host.
    const probe = 'const s=require("node:net").connect(443,"203.0.113.1");const t=setTimeout(()=>{console.log("TIMEOUT");process.exit(0)},5000);s.on("connect",()=>{console.log("CONNECTED");process.exit(0)});s.on("error",e=>{clearTimeout(t);console.log(e.code);process.exit(0)})';
    const job: JailSpec = { ...fixtureJob(base), networkMode: 'container-stack', containerNetwork: networks.stackNetwork };
    const res = await runSandboxedCommand(backend, job, process.execPath, ['-e', probe], {}, { timeoutMs: 60_000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^(ENETUNREACH|EHOSTUNREACH)$/, `stack network egress: ${res.stdout.trim()}`);
  } finally {
    cleanupTwoNetworks(runtime, networks);
    fs.rmSync(base, { recursive: true, force: true });
  }
  const left = execFileSync(runtime, ['network', 'ls', '--filter', `name=qa-contract-${process.pid}`, '--format', '{{.Name}}'], { encoding: 'utf8', timeout: 15_000 }).trim();
  assert.equal(left, '');
});

// ---------------------------------------------------------------------------
// The production callers on an explicitly chosen backend: QA_SANDBOX_BACKEND
// picks it, so ubuntu-latest runs both Linux backends and macOS runs Seatbelt
// (and the container when asked). A backend named in
// QA_REQUIRE_SANDBOX_BACKENDS fails instead of skipping.

function integrationBackendReady(name: SandboxBackendName, t: { skip: (message: string) => void }): boolean {
  const skip = (why: string): false => {
    if (required.has(name)) assert.fail(`sandbox backend ${name} is required but ${why}`);
    t.skip(why);
    return false;
  };
  if (name === 'seatbelt') {
    return process.platform === 'darwin' && new SeatbeltBackend().isAvailable() ? true : skip('Seatbelt is unavailable on this host');
  }
  if (name === 'bwrap') {
    if (process.platform !== 'linux') return skip('bwrap runs on Linux only');
    const backend = new BwrapBackend();
    return backend.isAvailable() ? true : skip(`bwrap is unavailable: ${backend.unavailableReason}`);
  }
  const backend = containerBackendOrSkip(t);
  if (!backend) return false;
  // Both callers need host loopback ports (the stack, the egress proxy).
  return backend.supportsLoopbackBridge ? true : skip('the container backend bridges host loopback ports only on a Linux host');
}

async function withSandboxBackend<T>(name: SandboxBackendName, extraEnv: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const keys = ['QA_SANDBOX_BACKEND', ...Object.keys(extraEnv)];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.QA_SANDBOX_BACKEND = name;
  Object.assign(process.env, extraEnv);
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const RUNNER_PROBE = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const [repoFile] = process.argv.slice(1);
const out = { home: process.env.HOME, tmpdir: process.env.TMPDIR, key: process.env.QA_PLANTED_API_KEY ?? null };
try { fs.readFileSync(repoFile, 'utf8'); out.repo = 'READ'; } catch (error) { out.repo = error.code; }
const s = net.connect(Number(process.env.BE_PORT), '127.0.0.1');
let data = '';
s.setEncoding('utf8');
s.on('data', (c) => { data += c; });
s.on('end', () => { out.stack = data; console.log(JSON.stringify(out)); });
s.on('error', (error) => { out.stack = error.code; console.log(JSON.stringify(out)); });
`;

const FAKE_AGENT = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const file = path.join(process.cwd(), 'work', 'audit', 'cart.json');",
  'let repo;',
  'try { fs.readFileSync(process.env.QA_FAKE_REPO_FILE, "utf8"); repo = "READ"; } catch (error) { repo = error.code; }',
  'fs.mkdirSync(path.dirname(file), { recursive: true });',
  'fs.writeFileSync(file, JSON.stringify({ from: "fake-agent", repo, key: process.env.QA_PLANTED_API_KEY ?? null }));',
  "console.log(JSON.stringify({ type: 'text', part: { text: 'done' } }));",
].join('\n');

for (const name of ['seatbelt', 'bwrap', 'container'] as const) {
  test(`runnerCommand on ${name}: the declared BE_PORT answers, the repository, host HOME and secrets stay out`, async (t) => {
    if (!integrationBackendReady(name, t)) return;
    const base = tempDir(`jail-runner-${name}-`);
    const server = await listenPong();
    try {
      const ws = path.join(base, 'workspace');
      fs.mkdirSync(ws, { recursive: true });
      const port = (server.address() as net.AddressInfo).port;
      const res = await withSandboxBackend(name, { QA_PLANTED_API_KEY: 'planted-secret' }, () =>
        runnerCommand(ws, ['-e', RUNNER_PROBE, path.join(ROOT, 'package.json')], { BE_PORT: String(port) }, { timeoutMs: 60_000 }));
      assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
      const out = JSON.parse(res.stdout.trim().split('\n').at(-1) ?? '{}');
      assert.equal(out.stack, 'pong', 'the declared stack port answers');
      assert.match(String(out.repo), /^(EACCES|EPERM|ENOENT)$/, 'the repository is unreadable');
      assert.equal(out.home, out.tmpdir, 'HOME is the job temp folder');
      assert.match(String(out.home), /qa-broker-run-/);
      assert.notEqual(out.home, os.homedir());
      assert.equal(out.key, null, 'a planted *_API_KEY variable stays out');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test(`OpenCodeAdapter on ${name}: a fake agent runs jailed and its output is read back`, async (t) => {
    if (!integrationBackendReady(name, t)) return;
    const base = fs.realpathSync(tempDir(`jail-agent-${name}-`));
    const workspace = path.join(base, 'workspace');
    const control = path.join(base, 'control');
    const binDir = path.join(base, 'bin');
    try {
      for (const dir of [path.join(workspace, 'work', 'mapping'), control, binDir]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(workspace, 'work', 'mapping', 'cart.md'), '| e2e/web/cart-001.spec.ts |\n');
      const bin = path.join(binDir, 'fake-opencode');
      fs.writeFileSync(bin, FAKE_AGENT, { mode: 0o755 });
      const auditor = loadRolesManifest().roles.auditor;
      const adapter = new OpenCodeAdapter({ bin, sourceOpenCodeDbPath: path.join(base, 'missing.db'), extraReadSubpaths: [binDir] });
      const res = await withSandboxBackend(name, { QA_PLANTED_API_KEY: 'planted-secret', QA_FAKE_REPO_FILE: path.join(ROOT, 'package.json') }, () =>
        adapter.run({
          jobId: `auditor:cart:${name}`,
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
        }));
      assert.equal(res.status, 'ok', res.error);
      const written = JSON.parse(fs.readFileSync(path.join(workspace, 'work', 'audit', 'cart.json'), 'utf8'));
      assert.equal(written.from, 'fake-agent');
      assert.match(String(written.repo), /^(EACCES|EPERM|ENOENT)$/, 'the agent cannot read the repository');
      assert.equal(written.key, null, 'a planted *_API_KEY variable stays out');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
}
