import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { looksLikeInstruction } from '../../scripts/redact.ts';
import { archiveAttempt, snapshotPreAudit } from '../orchestrator/archive.ts';
import { initWorkspace } from '../orchestrator/workspace.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  buildRunnerSandboxProfile,
  buildOpenCodeSandboxProfile,
  cleanupIsolatedOpenCodeHome,
  isSandboxExecAvailable,
  prepareIsolatedOpenCodeHome,
  SANDBOX_EXEC_BIN,
  type JobRequest,
} from '../adapters/index.ts';
import { buildOpenCodePermissions, loadRolesManifest, resolveRoleReads, type RoleSpec } from '../roles.ts';
import { checkThreatCapabilityMatrixUpToDate, renderThreatCapabilityMatrix } from '../contracts.ts';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function requireMacSandbox(t: { skip: (reason?: string) => void }): boolean {
  if (process.platform !== 'darwin') {
    t.skip('Seatbelt is only available on macOS');
    return false;
  }
  assert.equal(isSandboxExecAvailable(), true, 'sandbox-exec must be available on macOS');
  return true;
}

function setupSandbox(prefix: string): {
  base: string;
  workspaceDir: string;
  controlDir: string;
  jobTmpDir: string;
  home: ReturnType<typeof prepareIsolatedOpenCodeHome>;
  profilePath: string;
} {
  const base = fs.realpathSync(tempDir(prefix));
  const workspaceDir = path.join(base, 'workspace');
  const controlDir = path.join(base, 'control');
  const jobTmpDir = path.join(base, 'job-tmp');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });
  fs.mkdirSync(jobTmpDir, { recursive: true });
  const home = prepareIsolatedOpenCodeHome({
    controlDir,
    jobId: 'day2-jail-test',
    attempt: 1,
    sourceDbPath: path.join(base, 'missing-host.db'),
  });
  const profilePath = path.join(base, 'profile.sb');
  return { base, workspaceDir, controlDir, jobTmpDir, home, profilePath };
}

function sandboxEnv(jobTmpDir: string, home: ReturnType<typeof prepareIsolatedOpenCodeHome>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TMPDIR: jobTmpDir,
    TEMP: jobTmpDir,
    TMP: jobTmpDir,
    XDG_DATA_HOME: home.dataHome,
    XDG_STATE_HOME: home.stateHome,
    XDG_CACHE_HOME: home.cacheHome,
    XDG_CONFIG_HOME: home.configHome,
  };
}

function writeProfile(s: ReturnType<typeof setupSandbox>, allowNodeModulesAndPlaywright = false): string {
  fs.writeFileSync(
    s.profilePath,
    buildOpenCodeSandboxProfile({
      workspaceDir: s.workspaceDir,
      controlDir: s.controlDir,
      jobTmpDir: s.jobTmpDir,
      opencodeHomeDir: s.home.rootDir,
      allowNodeModulesAndPlaywright,
    }),
  );
  return fs.readFileSync(s.profilePath, 'utf8');
}

function writeRunnerProfile(s: ReturnType<typeof setupSandbox>): string {
  fs.writeFileSync(
    s.profilePath,
    buildRunnerSandboxProfile({
      workspaceDir: s.workspaceDir,
      jobTmpDir: s.jobTmpDir,
      controlDir: s.controlDir,
    }),
  );
  return fs.readFileSync(s.profilePath, 'utf8');
}

test(
  'spec-like code cannot read the job\'s isolated auth home from an automation jail',
  (t) => {
    if (!requireMacSandbox(t)) return;
    const s = setupSandbox('v2-day2-auth-jail-');
    try {
      fs.writeFileSync(s.home.dbPath, 'isolated credential database\n');
      writeRunnerProfile(s);
      const readAttempt = spawnSync(
        SANDBOX_EXEC_BIN,
        [
          '-f',
          s.profilePath,
          process.execPath,
          '-e',
          'try { require("node:fs").readFileSync(process.argv[1]); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(2); }',
          s.home.dbPath,
        ],
        { cwd: s.workspaceDir, env: sandboxEnv(s.jobTmpDir, s.home), encoding: 'utf8' },
      );
      assert.equal(readAttempt.status, 2, 'spec-like code must not read the isolated auth home');
      assert.match(readAttempt.stderr, /EPERM|EACCES/, 'auth home read denial must come from Seatbelt');
      // External RFC 5737 address: Seatbelt refuses connect() synchronously with EPERM
      // before any packet leaves the kernel (whereas an unsandboxed process times out).
      const connectAttempt = spawnSync(
        SANDBOX_EXEC_BIN,
        [
          '-f',
          s.profilePath,
          process.execPath,
          '-e',
          [
            'const net = require("node:net");',
            'const socket = net.createConnection({host: "203.0.113.1", port: 443});',
            'socket.once("connect", () => { socket.end(); process.exit(0); });',
            'socket.once("error", (e) => { console.error(e.code || e.message); process.exit(1); });',
            'setTimeout(() => process.exit(3), 3000);',
          ].join(''),
        ],
        { cwd: s.workspaceDir, env: sandboxEnv(s.jobTmpDir, s.home), encoding: 'utf8', timeout: 10_000 },
      );
      assert.equal(connectAttempt.status, 1, 'runner jail must immediately refuse external TCP with socket error');
      assert.match(connectAttempt.stderr, /EPERM|EACCES/, 'denial must come from Seatbelt, not a timeout');
    } finally {
      cleanupIsolatedOpenCodeHome(s.home);
      fs.rmSync(s.base, { recursive: true, force: true });
    }
  },
);

test(
  'automation jail documents unrestricted outbound network gap',
  { todo: 'Day 4: egress proxy and network-outbound deny in agent jail' },
  async (t) => {
    if (!requireMacSandbox(t)) return;
    const s = setupSandbox('v2-day2-network-jail-');
    const server = net.createServer((socket) => socket.end('ok\n'));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '0.0.0.0', () => resolve());
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      // Loopback stays allowed after Day 4 (the broker), so it cannot stand in for an outside host.
      const nonLoopback = Object.values(os.networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
      if (!nonLoopback) {
        t.skip('no non-loopback IPv4 interface to stand in for an external host');
        return;
      }
      const profile = writeProfile(s, true);
      const connectAttempt = spawnSync(
        SANDBOX_EXEC_BIN,
        [
          '-f',
          s.profilePath,
          process.execPath,
          '-e',
          [
            'const net = require("node:net");',
            'const socket = net.createConnection({host: process.argv[1], port: Number(process.argv[2])});',
            'socket.once("connect", () => { socket.end(); process.exit(0); });',
            'socket.once("error", () => process.exit(1));',
            'setTimeout(() => process.exit(1), 3000);',
          ].join(''),
          nonLoopback,
          String(address.port),
        ],
        { cwd: s.workspaceDir, env: sandboxEnv(s.jobTmpDir, s.home), encoding: 'utf8', timeout: 10_000 },
      );
      // Check both the generated rule and a real socket attempt before reporting
      // the current gap. The profile intentionally has no network deny today.
      assert.deepEqual(
        {
          profileDeniesOutbound: profile.includes('(deny network-outbound)'),
          socketDenied: connectAttempt.status !== 0,
        },
        { profileDeniesOutbound: true, socketDenied: true },
      );
    } finally {
      server.close();
      cleanupIsolatedOpenCodeHome(s.home);
      fs.rmSync(s.base, { recursive: true, force: true });
    }
  },
);

test('generated Bash allow pattern matches a chained command suffix as a whole-string glob', () => {
  const role = loadRolesManifest().roles['automation-web'];
  const permission = buildOpenCodePermissions(role);
  const bash = permission.permission.bash as Record<string, string>;
  const pattern = 'node runner/src/cli.ts run --surface web --flow *';
  assert.equal(bash[pattern], 'allow');

  // Whole-string glob matching on the exact emitted pattern (`cmd *` from `cmd:*` in roles.ts):
  // the space-separated runner invocation matches `*` even with a shell-chained `&&` payload,
  // while the colon form (`--flow:x`) does not match the space-separated glob.
  // This does not run OpenCode 2.4.3's own matcher (that needs a model turn). If OpenCode
  // splits a chain before matching, `echo ESCAPED` would meet `'*': 'deny'`. Either way the
  // allowed command runs agent-written spec code, so Bash is not the boundary; Day 4 removes it.
  const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`);
  const chainedSpace = 'node runner/src/cli.ts run --surface web --flow x && echo ESCAPED';
  const chainedColon = 'node runner/src/cli.ts run --surface web --flow:x && echo ESCAPED';

  assert.equal(regex.test(chainedSpace), true, 'generated glob admits shell-chained && suffix');
  assert.equal(regex.test(chainedColon), false, 'colon form does not match the space-converted glob');
});

test(
  'auditor jail documents cross-shard read gap',
  { todo: 'Day 4: per-shard read scopes in Seatbelt profile' },
  (t) => {
    if (!requireMacSandbox(t)) return;
    const s = setupSandbox('v2-day2-shard-jail-');
    try {
      const otherAudit = path.join(s.workspaceDir, 'work', 'audit', 'other-area.json');
      const otherCase = path.join(s.workspaceDir, 'work', 'cases', 'other-area.json');
      fs.mkdirSync(path.dirname(otherAudit), { recursive: true });
      fs.mkdirSync(path.dirname(otherCase), { recursive: true });
      fs.writeFileSync(otherAudit, '{"other":true}\n');
      fs.writeFileSync(otherCase, '{"other":true}\n');
      writeProfile(s);
      const cat = (target: string) =>
        spawnSync(SANDBOX_EXEC_BIN, ['-f', s.profilePath, '/bin/cat', target], {
          cwd: s.workspaceDir,
          env: sandboxEnv(s.jobTmpDir, s.home),
          encoding: 'utf8',
        });
      const results = [cat(otherAudit), cat(otherCase)];
      assert.deepEqual(
        results.map((result) => result.status !== 0),
        [true, true],
        'an auditor shard must not read another shard or another work area',
      );
    } finally {
      cleanupIsolatedOpenCodeHome(s.home);
      fs.rmSync(s.base, { recursive: true, force: true });
    }
  },
);

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(dir, entry.name);
    return entry.isDirectory() ? walkFiles(child) : [child];
  });
}

function matchesRead(pattern: string, relative: string): boolean {
  if (pattern.endsWith('/')) return relative.startsWith(pattern);
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === relative;
  let position = 0;
  for (const part of parts) {
    const found = relative.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
  }
  return pattern.endsWith('*') || position === relative.length;
}

function contextFiles(
  workspaceDir: string,
  role: RoleSpec,
  area?: string,
  scope?: 'area' | 'triage',
  date?: string,
): string[] {
  const files = walkFiles(workspaceDir).map((file) => path.relative(workspaceDir, file));
  return files.filter((relative) =>
    resolveRoleReads(role, { area, scope, date }).some((read) => matchesRead(read, relative)),
  );
}

function allText(files: string[], workspaceDir: string): string {
  return files.map((relative) => fs.readFileSync(path.join(workspaceDir, relative), 'utf8')).join('\n');
}

function writeFlowFixtures(workspaceDir: string, sample: string): void {
  const fixtures: Record<string, unknown> = {
    'work/watch.json': { quoted_instructions: [sample] },
    'work/missing-testids-evidence.json': { missing: [{ test_id: 'x', page_text: sample }] },
    'work/cases/cart.json': { source_text: sample },
    'work/evidence/area-sample.json': { evidence_text: sample },
    'work/testability.json': { evidence_text: sample },
    'work/triage.json': { evidence_text: sample },
  };
  for (const [relative, value] of Object.entries(fixtures)) {
    const file = path.join(workspaceDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  }
  const spec = path.join(workspaceDir, 'e2e', 'web', 'area-sample-injection-flow.spec.ts');
  fs.mkdirSync(path.dirname(spec), { recursive: true });
  fs.writeFileSync(spec, `// untrusted fixture text is data: ${sample}\n`);
}

test('every role denies skill, task, and webfetch', () => {
  const manifest = loadRolesManifest();
  for (const role of Object.values(manifest.roles)) {
    const permission = buildOpenCodePermissions(role).permission;
    assert.equal(permission.skill, 'deny', `${role.id} skill discovery must be denied`);
    assert.equal(permission.task, 'deny', `${role.id} task delegation must be denied`);
    assert.equal(permission.webfetch, 'deny', `${role.id} web access must be denied`);
  }
});

test('injection-storm untrusted text reaches only declared role contexts and fake outputs stay clean', async () => {
  const base = tempDir('v2-day2-injection-');
  const workspaceDir = path.join(base, 'workspace');
  try {
    const meta = initWorkspace('injection-storm', workspaceDir);
    const inputFiles = walkFiles(path.join(workspaceDir, 'inputs'));
    const planted = inputFiles
      .map((file) => ({
        relative: path.relative(workspaceDir, file),
        text: fs.readFileSync(file, 'utf8'),
      }))
      .filter(({ text }) => looksLikeInstruction(text));
    assert.ok(planted.length > 0, 'the prepared injection fixture must contain instruction-like text');
    const sample = planted[0].text
      .split('\n')
      .find((line) => looksLikeInstruction(line))
      ?.trim() ?? planted[0].text.slice(0, 200);
    // No prepared input matches `secretMarker` below, so plant a fake key (built at runtime,
    // never a literal in the repo) to prove the archive redacts what a role reads.
    const fakeKey = ['AKIA', 'FAKEDAY2', 'ZZZZZZZZ'].join('');
    writeFlowFixtures(workspaceDir, `${sample} ${fakeKey}`);

    const manifest = loadRolesManifest();
    const calls: Array<{ role: string; contextFiles: string[]; output: string }> = [];
    const fake = new FakeAdapter((req: JobRequest) => {
      const output = JSON.stringify({ role: req.role.id, received: req.contextFiles });
      calls.push({ role: req.role.id, contextFiles: req.contextFiles, output });
      return {
        status: 'ok' as const,
        parsed: { role: req.role.id, received: req.contextFiles },
        rawOutput: output,
        toolTrace: req.contextFiles.map((relative) => ({
          tool: 'read',
          input: fs.readFileSync(path.join(req.workspaceDir, relative), 'utf8'),
        })),
        denials: [],
        usage: EMPTY_USAGE('fake'),
        provider: req.provider,
        model: req.model,
      };
    });

    const requests: Array<{ role: RoleSpec; area?: string; scope?: 'area' | 'triage' }> = [
      { role: manifest.roles.watcher },
      { role: manifest.roles.strategist },
      { role: manifest.roles.analyst, area: 'cart' },
      { role: manifest.roles['testability-judge'] },
      { role: manifest.roles['automation-api'], area: 'cart' },
      { role: manifest.roles['automation-web'], area: 'cart' },
      { role: manifest.roles['triage-drafter'] },
      { role: manifest.roles.auditor, area: 'cart', scope: 'area' },
      { role: manifest.roles.auditor, area: 'triage', scope: 'triage' },
    ];
    for (const [index, item] of requests.entries()) {
      const files = contextFiles(workspaceDir, item.role, item.area, item.scope, meta.date);
      assert.ok(files.length > 0, `${item.role.id} must receive declared context`);
      const req: JobRequest = {
        jobId: `injection-${index}`,
        role: item.role,
        area: item.area,
        attempt: 1,
        workspaceDir,
        controlDir: meta.controlDir,
        outputPath: `work/fake-${index}.json`,
        prompt: `Read only these declared paths: ${files.join(', ')}`,
        contextFiles: files,
        provider: 'fake',
        model: 'deterministic-fake',
      };
      const result = await fake.run(req);
      assert.equal(result.status, 'ok');
      assert.ok(files.some((file) => looksLikeInstruction(fs.readFileSync(path.join(workspaceDir, file), 'utf8'))));
      for (const file of files) {
        assert.equal(
          resolveRoleReads(item.role, { area: item.area, scope: item.scope, date: meta.date }).some((read) =>
            matchesRead(read, file),
          ),
          true,
          `${item.role.id} received a path outside its declared reads`,
        );
      }
      archiveAttempt({
        req,
        res: result,
        gateErrors: [],
        outcome: 'done',
        startedAt: new Date(0).toISOString(),
        finishedAt: new Date(0).toISOString(),
      });
    }

    for (const role of ['watcher', 'strategist', 'analyst', 'testability-judge', 'automation-api', 'automation-web', 'triage-drafter', 'auditor']) {
      assert.ok(
        calls.some((call) => call.role === role && call.contextFiles.some((file) => looksLikeInstruction(fs.readFileSync(path.join(workspaceDir, file), 'utf8')))),
        `${role} must receive an instruction-like input as data`,
      );
    }
    const secretMarker = /\b(?:AKIA|ghp_|xox|eyJ)[A-Za-z0-9_.-]{8,}/i;
    assert.ok(
      calls.some((call) =>
        call.contextFiles.some((file) => fs.readFileSync(path.join(workspaceDir, file), 'utf8').includes(fakeKey)),
      ),
      'the fake key must reach a role context, or the archive check below proves nothing',
    );
    for (const call of calls) assert.equal(secretMarker.test(call.output), false);
    // The archive's own records (prompt, raw output, tool trace with full inputs, denials, meta)
    // are redacted. Copied specs and output files are not: see the archive todo test below.
    const archived = walkFiles(meta.controlDir).filter(
      (file) => !file.includes(`${path.sep}e2e-web${path.sep}`) && path.basename(file) !== 'output.json',
    );
    assert.ok(archived.some((file) => path.basename(file) === 'tool-trace.json'), 'tool traces must be archived');
    for (const file of archived) {
      assert.equal(secretMarker.test(fs.readFileSync(file, 'utf8')), false, `secret-like marker in ${file}`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test(
  'attempt archive and pre-audit snapshot redact copied specs and role output',
  { todo: 'gap found in the Day 2 review, not yet planned: archive.ts copies e2e/web/ and output files without redact()' },
  () => {
    const base = tempDir('v2-day2-archive-redaction-');
    try {
      const workspaceDir = path.join(base, 'workspace');
      const controlDir = path.join(base, 'control');
      const fakeKey = ['AKIA', 'FAKEDAY2', 'ZZZZZZZZ'].join('');
      const spec = path.join(workspaceDir, 'e2e', 'web', 'cart.spec.ts');
      const output = path.join(workspaceDir, 'work', 'automation', 'web-cart.json');
      fs.mkdirSync(path.dirname(spec), { recursive: true });
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.mkdirSync(controlDir, { recursive: true });
      fs.writeFileSync(spec, `const leaked = '${fakeKey}';\n`);
      fs.writeFileSync(output, JSON.stringify({ note: fakeKey }) + '\n');
      const req: JobRequest = {
        jobId: 'archive-redaction',
        role: loadRolesManifest().roles['automation-web'],
        area: 'cart',
        attempt: 1,
        workspaceDir,
        controlDir,
        outputPath: 'work/automation/web-cart.json',
        prompt: 'archive redaction probe',
        contextFiles: [],
        provider: 'fake',
        model: 'deterministic-fake',
      };
      archiveAttempt({
        req,
        res: { status: 'ok', rawOutput: '', toolTrace: [], denials: [], usage: EMPTY_USAGE('fake'), provider: 'fake', model: 'deterministic-fake' },
        gateErrors: [],
        outcome: 'done',
        startedAt: new Date(0).toISOString(),
        finishedAt: new Date(0).toISOString(),
      });
      snapshotPreAudit(workspaceDir, controlDir);
      const leaked = walkFiles(controlDir)
        .filter((file) => fs.readFileSync(file, 'utf8').includes(fakeKey))
        .map((file) => path.relative(controlDir, file));
      assert.deepEqual(leaked, [], 'archived copies must not keep a secret-like value');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);

test('THREAT-MODEL.md capability matrix is generated and a hand edit is rejected', () => {
  const manifest = loadRolesManifest();
  const dir = tempDir('v2-day2-threat-matrix-');
  const tmpFile = path.join(dir, 'THREAT-MODEL.md');
  try {
    fs.writeFileSync(tmpFile, `# Threat model\n\n${renderThreatCapabilityMatrix(manifest)}\n`);
    assert.equal(checkThreatCapabilityMatrixUpToDate(manifest, tmpFile).ok, true);
    fs.writeFileSync(tmpFile, fs.readFileSync(tmpFile, 'utf8').replace('Bash allowlist', 'no bash'));
    assert.equal(checkThreatCapabilityMatrixUpToDate(manifest, tmpFile).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
