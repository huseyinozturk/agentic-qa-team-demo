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
import {
  buildOpenCodePermissions,
  loadRolesManifest,
  resolveRoleReads,
  resolveShardReadScope,
  resolveShardWriteScope,
  type RoleSpec,
} from '../roles.ts';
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
  'OpenCode jail denies external outbound network and permits only loopback',
  (t) => {
    if (!requireMacSandbox(t)) return;
    const s = setupSandbox('v2-day2-network-jail-');
    try {
      const profile = writeProfile(s);
      assert.equal(profile.includes('(deny network-outbound)'), true);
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
            'setTimeout(() => process.exit(1), 3000);',
          ].join(''),
        ],
        { cwd: s.workspaceDir, env: sandboxEnv(s.jobTmpDir, s.home), encoding: 'utf8', timeout: 10_000 },
      );
      assert.equal(connectAttempt.status, 1);
      assert.match(connectAttempt.stderr, /EPERM|EACCES/);
    } finally {
      cleanupIsolatedOpenCodeHome(s.home);
      fs.rmSync(s.base, { recursive: true, force: true });
    }
  },
);

test('all roles deny Bash and automation roles use only broker MCP tools', () => {
  const manifest = loadRolesManifest();
  for (const role of Object.values(manifest.roles)) {
    assert.equal(role.tools.includes('Bash'), false);
    assert.deepEqual(role.bash_allow, []);
    assert.equal(buildOpenCodePermissions(role).permission.bash, 'deny');
  }
  assert.deepEqual(manifest.roles['automation-api'].mcp_tools, ['spec_lint', 'spec_list', 'spec_run']);
  assert.deepEqual(manifest.roles['automation-web'].mcp_tools, ['spec_lint', 'spec_list', 'spec_run', 'aria_snapshot']);
});

test(
  'auditor shard reads only its mapping, cases, and mapped specs',
  (t) => {
    if (!requireMacSandbox(t)) return;
    const s = setupSandbox('v2-day2-shard-jail-');
    try {
      const fixtureFiles: Record<string, string> = {
        'work/mapping/cart.md': '| spec_path |\n|---|\n| e2e/web/cart-001.spec.ts |\n',
        'work/cases/cart.json': '{"area":"cart"}\n',
        'work/audit/cart.json': '{"area":"cart"}\n',
        'work/audit/other-area.json': '{"other":true}\n',
        'work/cases/other-area.json': '{"other":true}\n',
        'e2e/web/support.ts': 'export const support = true;\n',
        'e2e/web/cart-helper.ts': "import { support } from './support';\nexport const helper = support;\n",
        'e2e/web/cart-001.spec.ts': "import { helper } from './cart-helper';\n// cart\n",
        'e2e/web/other-001.spec.ts': '// other\n',
      };
      for (const [relative, text] of Object.entries(fixtureFiles)) {
        const target = path.join(s.workspaceDir, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
      }
      const auditor = loadRolesManifest().roles.auditor;
      const readScope = resolveShardReadScope(s.workspaceDir, auditor, { area: 'cart', scope: 'area' });
      const writeScope = resolveShardWriteScope(s.workspaceDir, auditor, { area: 'cart' });
      fs.writeFileSync(
        s.profilePath,
        buildOpenCodeSandboxProfile({
          workspaceDir: s.workspaceDir,
          controlDir: s.controlDir,
          jobTmpDir: s.jobTmpDir,
          opencodeHomeDir: s.home.rootDir,
          allowNodeModulesAndPlaywright: false,
          workspaceReadSubpaths: readScope.readSubpaths,
          workspaceReadLiterals: readScope.readLiterals,
          workspaceWriteSubpaths: writeScope.writeSubpaths,
          workspaceWriteLiterals: writeScope.writeLiterals,
        }),
      );
      const cat = (target: string) =>
        spawnSync(SANDBOX_EXEC_BIN, ['-f', s.profilePath, '/bin/cat', target], {
          cwd: s.workspaceDir,
          env: sandboxEnv(s.jobTmpDir, s.home),
          encoding: 'utf8',
        });
      const results = [
        cat(path.join(s.workspaceDir, 'work', 'audit', 'other-area.json')),
        cat(path.join(s.workspaceDir, 'work', 'cases', 'other-area.json')),
        cat(path.join(s.workspaceDir, 'e2e', 'web', 'other-001.spec.ts')),
      ];
      assert.deepEqual(
        results.map((result) => result.status !== 0),
        [true, true, true],
        'an auditor shard must not read another shard or another work area',
      );
      const allowed = [
        cat(path.join(s.workspaceDir, 'work', 'mapping', 'cart.md')),
        cat(path.join(s.workspaceDir, 'work', 'cases', 'cart.json')),
        cat(path.join(s.workspaceDir, 'e2e', 'web', 'cart-001.spec.ts')),
        cat(path.join(s.workspaceDir, 'e2e', 'web', 'cart-helper.ts')),
        cat(path.join(s.workspaceDir, 'e2e', 'web', 'support.ts')),
      ];
      assert.deepEqual(allowed.map((result) => result.status), [0, 0, 0, 0, 0]);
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
    // and every copied spec or output file are redacted.
    const archived = walkFiles(meta.controlDir);
    assert.ok(archived.some((file) => path.basename(file) === 'tool-trace.json'), 'tool traces must be archived');
    for (const file of archived) {
      assert.equal(secretMarker.test(fs.readFileSync(file, 'utf8')), false, `secret-like marker in ${file}`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('attempt archive and pre-audit snapshot redact copied specs and role output', () => {
  const base = tempDir('v2-day2-archive-redaction-');
  try {
    const workspaceDir = path.join(base, 'workspace');
    const controlDir = path.join(base, 'control');
    const fakeKey = ['AKIA', 'FAKEDAY2', 'ZZZZZZZZ'].join('');
    const spec = path.join(workspaceDir, 'e2e', 'web', 'cart.spec.ts');
    const output = path.join(workspaceDir, 'work', 'automation', 'web-cart.json');
    // A genuine binary screenshot (PNG magic + NUL bytes) must be copied intact.
    const png = path.join(workspaceDir, 'work', 'screens', 'cart.png');
    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0x00, 0x01, 0x02, 0x00, 0xfe, 0xff]),
    ]);
    // A planted symlink must be skipped, never copied as its target.
    const outside = path.join(base, 'outside-secret.txt');
    const workLink = path.join(workspaceDir, 'work', 'leak.txt');
    const specLink = path.join(workspaceDir, 'e2e', 'web', 'leak.ts');
    fs.mkdirSync(path.dirname(spec), { recursive: true });
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.mkdirSync(path.dirname(png), { recursive: true });
    fs.mkdirSync(controlDir, { recursive: true });
    fs.writeFileSync(outside, `outside ${fakeKey}\n`);
    fs.writeFileSync(spec, `const leaked = '${fakeKey}';\n`);
    fs.writeFileSync(output, JSON.stringify({ note: fakeKey }) + '\n');
    fs.writeFileSync(png, pngBytes);
    fs.symlinkSync(outside, workLink);
    fs.symlinkSync(outside, specLink);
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
      gateErrors: [`observed_quote not found: "${fakeKey}"`],
      outcome: 'done',
      startedAt: new Date(0).toISOString(),
      finishedAt: new Date(0).toISOString(),
    });
    snapshotPreAudit(workspaceDir, controlDir);
    const files = walkFiles(controlDir);
    const leaked = files
      .filter((file) => fs.readFileSync(file, 'utf8').includes(fakeKey))
      .map((file) => path.relative(controlDir, file));
    assert.deepEqual(leaked, [], 'archived copies must not keep a secret-like value');
    const archivedPng = files.find((file) => file.endsWith(`${path.sep}screens${path.sep}cart.png`));
    assert.ok(archivedPng, 'the binary screenshot must be archived');
    assert.deepEqual(fs.readFileSync(archivedPng!), pngBytes, 'a binary copy must keep its exact bytes');
    assert.deepEqual(
      files.filter((file) => path.basename(file) === 'leak.txt' || path.basename(file) === 'leak.ts'),
      [],
      'a planted symlink is skipped, never copied as its target',
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('archive copies refuse a link in any path segment and redact binary, Latin-1, BOM and NUL files', () => {
  const base = fs.realpathSync(tempDir('v2-archive-segments-'));
  try {
    const fakeKey = ['AKIA', 'FAKESEGMENT', 'ZZZZZZZZ'].join('');
    const workspaceDir = path.join(base, 'workspace');
    const controlDir = path.join(base, 'control');
    const outside = path.join(base, 'outside');
    const write = (file: string, data: string | Buffer): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    };
    // Host folders reached only through a linked folder: never copied.
    write(path.join(outside, 'out', 'web-cart.json'), '{"note":"HOST-OUTPUT-MARKER"}\n');
    write(path.join(outside, 'e2e', 'web', 'host.spec.ts'), '// HOST-E2E-MARKER\n');
    write(path.join(outside, 'nested', 'deep.txt'), 'HOST-NESTED-MARKER\n');
    fs.mkdirSync(path.join(workspaceDir, 'work'), { recursive: true });
    fs.mkdirSync(controlDir, { recursive: true });
    fs.symlinkSync(path.join(outside, 'out'), path.join(workspaceDir, 'work', 'automation'));
    fs.symlinkSync(path.join(outside, 'e2e'), path.join(workspaceDir, 'e2e'));
    fs.mkdirSync(path.join(workspaceDir, 'work', 'nested'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'nested'), path.join(workspaceDir, 'work', 'nested', 'linked'));

    // Workspace files in every encoding an agent or a runner can leave behind.
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xfe, 0xff])]);
    const blobHead = Buffer.from([0x00, 0xff, 0x10, 0x80]);
    write(path.join(workspaceDir, 'work', 'screens', 'cart.png'), png);
    write(path.join(workspaceDir, 'work', 'blob.bin'), Buffer.concat([blobHead, Buffer.from(` ${fakeKey} `), Buffer.from([0x00, 0xc3])]));
    write(path.join(workspaceDir, 'work', 'latin1.log'), Buffer.from('café token=LATIN1SECRET99\n', 'latin1'));
    write(path.join(workspaceDir, 'work', 'bom.json'), `﻿{"note":"${fakeKey}"}\n`);
    write(path.join(workspaceDir, 'work', 'nul.ts'), `const a = 1;\u0000 const k = '${fakeKey}';\n`);
    write(path.join(workspaceDir, 'work', 'empty.txt'), '');
    const fifo = spawnSync('mkfifo', [path.join(workspaceDir, 'work', 'pipe')]);

    const req: JobRequest = {
      jobId: 'archive-segments',
      role: loadRolesManifest().roles['automation-web'],
      area: 'cart',
      attempt: 1,
      workspaceDir,
      controlDir,
      outputPath: 'work/automation/web-cart.json',
      prompt: 'archive segment probe',
      contextFiles: [],
      provider: 'fake',
      model: 'deterministic-fake',
    };
    const attemptDir = archiveAttempt({
      req,
      res: { status: 'ok', rawOutput: '', toolTrace: [], denials: [], usage: EMPTY_USAGE('fake'), provider: 'fake', model: 'deterministic-fake' },
      gateErrors: [],
      outcome: 'done',
      startedAt: new Date(0).toISOString(),
      finishedAt: new Date(0).toISOString(),
    });
    const snapDir = snapshotPreAudit(workspaceDir, controlDir);

    assert.equal(fs.existsSync(path.join(attemptDir, 'output.json')), false, 'an output file under a linked folder is not copied');
    const files = walkFiles(controlDir);
    for (const file of files) {
      const text = fs.readFileSync(file).toString('latin1');
      assert.doesNotMatch(text, /HOST-(OUTPUT|E2E|NESTED)-MARKER/, `host file copied into ${path.relative(controlDir, file)}`);
      assert.equal(text.includes(fakeKey), false, `secret-like value in ${path.relative(controlDir, file)}`);
      assert.equal(text.includes('LATIN1SECRET99'), false, `secret-like value in ${path.relative(controlDir, file)}`);
    }
    assert.deepEqual(files.filter((file) => file.includes(`${path.sep}e2e-web${path.sep}`)), [], 'a linked e2e folder is never entered');
    const snap = (rel: string): Buffer => fs.readFileSync(path.join(snapDir, 'work', rel));
    assert.deepEqual(snap('screens/cart.png'), png, 'a genuine binary keeps its exact bytes');
    const blob = snap('blob.bin');
    assert.deepEqual(blob.subarray(0, blobHead.length), blobHead, 'a binary file keeps its bytes around the redaction');
    assert.ok(blob.toString('latin1').includes('[REDACTED:vendor-prefix]'));
    assert.deepEqual(snap('latin1.log'), Buffer.from('café token=[REDACTED:key-value]\n', 'latin1'), 'Latin-1 text is redacted without mangling its other bytes');
    assert.deepEqual(snap('bom.json').subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]), 'a UTF-8 BOM is kept');
    assert.ok(snap('bom.json').toString('utf8').includes('[REDACTED:vendor-prefix]'));
    assert.ok(snap('nul.ts').toString('utf8').startsWith('const a = 1;\u0000 const k = '), 'a NUL in a text file is kept');
    assert.equal(snap('empty.txt').length, 0, 'an empty file is copied empty');
    if (fifo.status === 0) assert.equal(fs.existsSync(path.join(snapDir, 'work', 'pipe')), false, 'a FIFO is skipped, never opened');

    // A linked work folder itself is never entered either.
    const ws2 = path.join(base, 'workspace-2');
    const control2 = path.join(base, 'control-2');
    fs.mkdirSync(ws2, { recursive: true });
    fs.symlinkSync(path.join(outside, 'nested'), path.join(ws2, 'work'));
    const snap2 = snapshotPreAudit(ws2, control2);
    assert.deepEqual(walkFiles(snap2).map((file) => path.basename(file)), ['snapshot-meta.json']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('THREAT-MODEL.md capability matrix is generated and a hand edit is rejected', () => {
  const manifest = loadRolesManifest();
  const dir = tempDir('v2-day2-threat-matrix-');
  const tmpFile = path.join(dir, 'THREAT-MODEL.md');
  try {
    fs.writeFileSync(tmpFile, `# Threat model\n\n${renderThreatCapabilityMatrix(manifest)}\n`);
    assert.equal(checkThreatCapabilityMatrixUpToDate(manifest, tmpFile).ok, true);
    fs.writeFileSync(tmpFile, fs.readFileSync(tmpFile, 'utf8').replace('MCP: spec_lint', 'no broker tool'));
    assert.equal(checkThreatCapabilityMatrixUpToDate(manifest, tmpFile).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
