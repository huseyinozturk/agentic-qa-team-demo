// ClearLedger seeded bugs, isolated copies, leak scan and kill matrix (all
// bench-only). No model call: the specs are written here, every server is local.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { ROOT } from '../../control/lib.ts';
import { runSandboxedCommand, selectSandboxBackend, type JailSpec } from '../adapters/index.ts';
import { runnerJailSpec } from '../broker/tools.ts';
import { InfraError } from '../orchestrator/infra-error.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { loadTargetProfile } from '../profile.ts';
import { loadRolesManifest } from '../roles.ts';
import { startAppServer } from '../evals/clearledger/app-server.ts';
import {
  parseKillMatrixArgs,
  runClearLedgerKillMatrix,
  type ClearLedgerKillMatrix,
  type ClearLedgerKillMatrixInvalid,
  type KillMatrixOptions,
} from '../evals/clearledger/kill-matrix.ts';
import {
  folderSources,
  LEAK_SURFACES,
  NATURAL_TERMS,
  promptSources,
  runLeakScan,
  scanSources,
  serverSources,
  workspaceSources,
  type LeakFinding,
} from '../evals/clearledger/leak-scan.ts';
import { isInside, prepareOutDir, reportLine } from '../evals/clearledger/outputs.ts';
import { appTreeSha256, createOverlay, patchMatches, withOverlay } from '../evals/clearledger/overlay.ts';
import { APP_DIR, loadSeededBugs, parseSeededBugs, registrySha256, SEEDED_BUGS_FILE, type SeededBug } from '../evals/clearledger/registry.ts';
import { cleanProblem, parseTap, runValidity, targetProblem, type TapTest, type TestFileRun, type ValidityReport } from '../evals/clearledger/validity.ts';

const PROJECT_FILE = path.join(APP_DIR, 'qa-project.yaml');
const CLI = path.join(ROOT, 'v2', 'evals', 'clearledger', 'kill-matrix.ts');
const registry = loadSeededBugs();
const appBefore = appTreeSha256();

// Everything these tests start works below one private folder, so what is left
// in it at the end was left behind by the code under test.
const outerTmp = process.env.TMPDIR;
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cl-matrix-test-')));
const tmp = path.join(base, 'tmp');
fs.mkdirSync(tmp);
process.env.TMPDIR = tmp;
after(() => {
  if (outerTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = outerTmp;
  fs.rmSync(base, { recursive: true, force: true });
});

const leftovers = (): string[] => fs.readdirSync(tmp);
/** Every process these tests started names a path below the private folder. */
function ownProcesses(): string[] {
  const processes = spawnSync('ps', ['-Aww', '-o', 'command'], { encoding: 'utf8' });
  assert.equal(processes.status, 0);
  return processes.stdout.split('\n').filter((line) => line.includes(tmp));
}
function assertNothingLeft(what: string): void {
  assert.deepEqual(leftovers(), [], `${what}: no temporary folder is left`);
  assert.deepEqual(ownProcesses(), [], `${what}: no process is left`);
}

let folders = 0;
const newFolder = (name: string): string => {
  const dir = path.join(base, `${name}-${++folders}`);
  fs.mkdirSync(dir);
  return dir;
};
/** The same folder through the system's own link, as macOS has one from `/var` to `/private/var`; null without one. */
const systemLinkTo = (dir: string): string | null => {
  const short = dir.replace(/^\/private(?=\/(?:var|tmp)\/)/, '');
  return short !== dir && fs.existsSync(short) ? short : null;
};
const bugOf = (id: string): SeededBug => {
  const bug = registry.bugs.find((entry) => entry.id === id);
  assert.ok(bug, id);
  return bug;
};
const readJson = <T>(dir: string, name: string): T => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as T;

// ---------------------------------------------------------------- the registry

test('registry: the 15 seeded bugs load, each patch fits the application exactly once', () => {
  assert.equal(registry.bugs.length, 15);
  assert.equal(registry.bugs.filter((bug) => bug.surface === 'api').length, 12);
  assert.equal(registry.bugs.filter((bug) => bug.surface === 'web').length, 3);
  for (const bug of registry.bugs) assert.equal(patchMatches(bug.patch), 1, bug.id);
  assert.match(registry.sha256, /^[0-9a-f]{64}$/);
  assert.equal(registrySha256(), registry.sha256);
});

test('registry: anything unexpected refuses the whole file', () => {
  const text = fs.readFileSync(SEEDED_BUGS_FILE, 'utf8');
  type Raw = { bugs: Array<Record<string, any>> } & Record<string, unknown>;
  const refuses = (what: string, change: (raw: Raw) => void, expected: RegExp): void => {
    const raw = YAML.parse(text) as Raw;
    change(raw);
    assert.throws(() => parseSeededBugs(YAML.stringify(raw)), expected, what);
  };
  assert.equal(parseSeededBugs(YAML.stringify(YAML.parse(text))).length, 15, 'the unchanged registry survives the round trip');

  refuses('a duplicate id', (raw) => { raw.bugs[1].id = raw.bugs[0].id; }, /repeat the id "cap-boundary"/);
  refuses('an id that is no slug', (raw) => { raw.bugs[0].id = 'Cap_Boundary'; }, /lowercase slug/);
  refuses('an unknown field', (raw) => { raw.bugs[0].note = 'x'; }, /unknown field\(s\): note/);
  refuses('an unknown top-level field', (raw) => { raw.extra = 1; }, /unknown field\(s\): extra/);
  refuses('a missing field', (raw) => { delete raw.bugs[0].rule_ref; }, /lacks required field\(s\): rule_ref/);
  refuses('another label', (raw) => { raw.label = 'real'; }, /must be "bench-only"/);
  refuses('no bugs', (raw) => { raw.bugs = []; }, /non-empty list/);
  refuses('an unknown surface', (raw) => { raw.bugs[0].surface = 'mobile'; }, /must be one of: api, web/);
  refuses('a surface that does not fit the file', (raw) => { raw.bugs[0].surface = 'web'; }, /only a web bug patches public\//);
  refuses('an unknown severity', (raw) => { raw.bugs[0].severity = 'huge'; }, /must be one of: critical/);
  refuses('an empty find', (raw) => { raw.bugs[0].patch.find = ' \n'; }, /must not be empty/);
  refuses('a patch that changes nothing', (raw) => { raw.bugs[0].patch.replace = raw.bugs[0].patch.find; }, /changes nothing/);
  refuses('no target test', (raw) => { raw.bugs[0].target_tests = []; }, /at least one test/);
  refuses('a target test that does not exist', (raw) => { raw.bugs[0].target_tests[0].name = 'no such test'; }, /is no test of test\/smoke\.test\.ts/);
  for (const file of ['../v2/roles.yaml', 'lib/../../v2/cli.ts', '/etc/hosts', 'C:\\app\\server.ts', 'lib\\..\\server.ts']) {
    refuses(file, (raw) => { raw.bugs[0].patch.file = file; }, /must stay inside demo-app\//);
  }
  for (const file of ['test/smoke.test.ts', 'docs/PRD.md', 'qa-project.yaml', 'lib/none.ts']) {
    refuses(file, (raw) => { raw.bugs[0].patch.file = file; }, /is not an allowed file|is no regular file/);
  }
  refuses('a slow pattern', (raw) => { raw.bugs[0].expected_failure = '(a+)+$'; }, /expected_failure/);
  refuses('a broken pattern', (raw) => { raw.bugs[0].expected_failure = '(400'; }, /not a valid regular expression/);
  refuses('a pattern that fits everything', (raw) => { raw.bugs[0].expected_failure = '.*'; }, /accept every failure/);

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => parseSeededBugs(text.replace('  - id: cap-boundary\n', `  - id: cap-boundary\n    ${key}: {}\n`)), /prototype key|unknown field/, key);
  }
  assert.throws(() => parseSeededBugs(text.replace('version: 1\n', 'version: 1\nversion: 1\n')), /not valid YAML/);
});

test('registry: a linked registry or a linked application file is refused', () => {
  const dir = newFolder('registry-links');
  const link = path.join(dir, 'bugs.yaml');
  fs.symlinkSync(SEEDED_BUGS_FILE, link);
  assert.throws(() => loadSeededBugs(link), /cannot be read safely: .*symlink/);
  assert.throws(() => registrySha256(link), /cannot be read safely/);
  assert.throws(() => loadSeededBugs(path.join(dir, 'none.yaml')), /does not exist/);

  // A registry outside the repository: no folder above it may be a link, however far up.
  const real = path.join(dir, 'real', 'deeper');
  fs.mkdirSync(real, { recursive: true });
  fs.copyFileSync(SEEDED_BUGS_FILE, path.join(real, 'bugs.yaml'));
  assert.equal(loadSeededBugs(path.join(real, 'bugs.yaml')).sha256, registry.sha256);
  fs.symlinkSync(real, path.join(dir, 'parent'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'ancestor'));
  for (const behind of [path.join(dir, 'parent', 'bugs.yaml'), path.join(dir, 'ancestor', 'deeper', 'bugs.yaml')]) {
    assert.throws(() => loadSeededBugs(behind), /cannot be read safely: .*symlink/, behind);
    assert.throws(() => registrySha256(behind), /cannot be read safely: .*symlink/, behind);
  }
  const viaSystemLink = systemLinkTo(real);
  if (viaSystemLink) assert.equal(loadSeededBugs(path.join(viaSystemLink, 'bugs.yaml')).sha256, registry.sha256);

  const app = path.join(dir, 'app');
  fs.cpSync(APP_DIR, app, { recursive: true, filter: (source) => path.basename(source) !== '.data' });
  assert.equal(loadSeededBugs(undefined, { appDir: app }).bugs.length, 15);
  fs.renameSync(path.join(app, 'server.ts'), path.join(dir, 'server.ts'));
  fs.symlinkSync(path.join(dir, 'server.ts'), path.join(app, 'server.ts'));
  assert.throws(() => loadSeededBugs(undefined, { appDir: app }), /lies behind a symlink: server\.ts/);
});

// ---------------------------------------------------------------- the isolated copy

test('overlay: one patch in a neutrally named copy; the application itself never changes', async () => {
  const bug = bugOf('web-finance-banner');
  let root = '';
  const result = await withOverlay({ bug }, (overlay) => {
    root = overlay.root;
    assert.doesNotMatch(overlay.root.slice(tmp.length), /bug|seed|mutant|clearledger/i);
    for (const { id } of registry.bugs) assert.ok(!overlay.root.includes(id));
    assert.equal(patchMatches(bug.patch, overlay.appDir), 0);
    for (const other of registry.bugs) if (other.id !== bug.id) assert.equal(patchMatches(other.patch, overlay.appDir), 1, other.id);
    for (const name of ['v2', 'node_modules', 'control', 'scripts', 'runner']) assert.ok(fs.lstatSync(path.join(root, name)).isSymbolicLink(), name);
    assert.deepEqual(fs.readFileSync(path.join(root, 'package.json')), fs.readFileSync(path.join(ROOT, 'package.json')));
    assert.ok(!fs.existsSync(path.join(overlay.appDir, '.data')));
    assert.notEqual(appTreeSha256(overlay.appDir), appBefore);
    assert.equal(appTreeSha256(), appBefore);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.ok(!fs.existsSync(root));
  await withOverlay({}, ({ appDir }) => assert.equal(appTreeSha256(appDir), appBefore, 'without a bug the copy is the application'));
  assertNothingLeft('after both copies');
});

test('overlay: no match and two matches are refused, and every way out removes the copy', async () => {
  const patched = (find: string): Pick<SeededBug, 'id' | 'patch'> => ({ id: 'x', patch: { file: 'server.ts', find, replace: 'changed' } });
  assert.throws(() => createOverlay({ bug: patched('text that is not there') }), /occurs 0 times in server\.ts; exactly 1 is required/);
  const twice = 'sendError(res, 404, "NOT_FOUND", "Expense not found.");';
  assert.equal(patchMatches({ file: 'server.ts', find: twice, replace: '' }), 2);
  assert.throws(() => createOverlay({ bug: patched(twice) }), /occurs 2 times/);
  assertNothingLeft('after refused patches');

  await assert.rejects(withOverlay({}, () => { throw new Error('the run broke'); }), /the run broke/);
  const aborted = AbortSignal.timeout(50);
  await assert.rejects(withOverlay({}, () => new Promise((_, reject) => {
    aborted.addEventListener('abort', () => reject(aborted.reason));
  })), { name: 'TimeoutError' });
  assertNothingLeft('after an error and a timeout');
  assert.equal(appTreeSha256(), appBefore);
});

test('overlay: links that leave the application stay out, and a changed application fails the run', async () => {
  const app = path.join(newFolder('app'), 'demo-app');
  fs.mkdirSync(path.join(app, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(app, '.data'));
  fs.writeFileSync(path.join(app, '.data', 'state.json'), '{}');
  fs.writeFileSync(path.join(app, 'lib', 'a.ts'), 'export const a = 1;\n');
  fs.symlinkSync(path.join(app, 'lib', 'a.ts'), path.join(app, 'inside.ts'));
  fs.symlinkSync(SEEDED_BUGS_FILE, path.join(app, 'outside.yaml'));
  fs.symlinkSync(path.join(app, '.data'), path.join(app, 'state'));
  await withOverlay({ appDir: app, links: false }, (overlay) => {
    assert.deepEqual(fs.readdirSync(overlay.appDir).sort(), ['inside.ts', 'lib']);
    assert.equal(fs.realpathSync(path.join(overlay.appDir, 'inside.ts')), path.join(overlay.appDir, 'lib', 'a.ts'));
    assert.ok(!fs.existsSync(path.join(overlay.root, 'v2')));
  });
  await assert.rejects(
    withOverlay({ appDir: app }, () => fs.writeFileSync(path.join(app, 'lib', 'a.ts'), 'export const a = 2;\n')),
    /changed while an isolated copy was in use/,
  );
  assertNothingLeft('after a changed application');
});

// ---------------------------------------------------------------- the server

test('server: own port and data; stop ends even one that ignores SIGTERM', async () => {
  const stubborn = { id: 'x', patch: { file: 'server.ts', find: 'process.on("SIGTERM", shutdown);', replace: 'process.on("SIGTERM", () => {});' } };
  await withOverlay({ bug: stubborn, links: false }, async ({ appDir }) => {
    const [first, second] = await Promise.all([startAppServer({ appDir, graceMs: 100 }), startAppServer({ appDir, graceMs: 100 })]);
    assert.notEqual(first.url, second.url);
    assert.notEqual(first.dataDir, second.dataDir);
    assert.equal(first.ended(), null);
    await Promise.all([first.stop(), second.stop(), first.stop()]);
    assert.match(first.ended() ?? '', /SIGKILL/);
    assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' });
    assert.ok(!fs.existsSync(first.dataDir) && !fs.existsSync(second.dataDir));
  });
  const broken = { id: 'x', patch: { file: 'server.ts', find: 'console.log("ClearLedger listening on "', replace: 'process.exit(3); console.log("ClearLedger listening on "' } };
  await withOverlay({ bug: broken, links: false }, ({ appDir }) =>
    assert.rejects(startAppServer({ appDir }), (error: unknown) =>
      error instanceof InfraError && error.code === 'server_start' && /exited with 3/.test(error.message)));
  assertNothingLeft('after the servers');
});

// ---------------------------------------------------------------- the leak scan

test('leak scan: application, workspace, prompts, answers and logs of a clean ClearLedger show nothing', async () => {
  const report = await runLeakScan();
  assert.deepEqual(report.findings, []);
  for (const surface of LEAK_SURFACES) assert.ok(report.sources[surface] > 0, surface);
  const prompts = promptSources(loadTargetProfile(PROJECT_FILE));
  assert.equal(report.sources.prompts, prompts.length);
  for (const id of Object.keys(loadRolesManifest().roles)) {
    assert.ok(prompts.some(({ text }) => new RegExp(`^Role: ${id} [(—]`).test(text)), `the prompt of ${id} is scanned`);
  }
  assertNothingLeft('after the scan');

  // The exceptions are exactly the ids that ClearLedger's own text contains.
  const text = folderSources('demo-app', APP_DIR).map((source) => source.text.toLowerCase()).join('\n');
  assert.deepEqual(registry.bugs.map((bug) => bug.id).filter((id) => text.includes(id)).sort(), [...NATURAL_TERMS].sort());
});

test('leak scan: a planted leak is found on every surface', async () => {
  const { bugs } = registry;
  const has = (findings: LeakFinding[], kind: LeakFinding['kind'], bugId: string | null, surface: string): void =>
    assert.ok(findings.some((entry) => entry.kind === kind && entry.bug_id === bugId && entry.surface === surface), `${surface}: ${kind} of ${bugId} in ${JSON.stringify(findings)}`);
  const cap = bugOf('cap-boundary');
  const profile = loadTargetProfile(PROJECT_FILE);

  // The application: an applied patch, a note, and a telling file name.
  await withOverlay({ bug: cap, links: false }, ({ appDir }) => {
    fs.writeFileSync(path.join(appDir, 'docs', 'notes.md'), 'See v2/evals/clearledger for the list.\n');
    fs.writeFileSync(path.join(appDir, 'lib', 'meals-cap.txt'), '');
    const findings = scanSources(bugs, folderSources('demo-app', appDir, true));
    has(findings, 'snippet', 'cap-boundary', 'demo-app');
    has(findings, 'mutated-source', 'cap-boundary', 'demo-app');
    has(findings, 'path', null, 'demo-app');
    has(findings, 'bug-id', 'meals-cap', 'demo-app');
  });

  // The workspace: what a project document says ends up in it.
  await withOverlay({ links: false }, ({ appDir }) => {
    fs.appendFileSync(path.join(appDir, 'docs', 'PRD.md'), `\n${cap.summary.replace(' at ', '\n  at ')}\n`);
    has(scanSources(bugs, workspaceSources(path.join(appDir, 'qa-project.yaml'))), 'description', 'cap-boundary', 'workspace');
  });

  const leaky = structuredClone(profile);
  leaky.harness.prompt_facts!.api_helper_line = `Hint: ${bugOf('dept-read').buggy_behavior}`;
  has(scanSources(bugs, promptSources(leaky)), 'description', 'dept-read', 'prompts');

  // The served pages: an added line, and a removed one that leaves no text behind.
  for (const [id, kind] of [['web-employee-approve', 'snippet'], ['web-finance-banner', 'mutated-source']] as const) {
    await withOverlay({ bug: bugOf(id), links: false }, async ({ appDir }) =>
      has(scanSources(bugs, await serverSources(appDir, profile)), kind, id, 'http'));
  }

  // The answer to a sign-in, and a served file in a folder below `public/`.
  await withOverlay({ links: false }, async ({ appDir }) => {
    const serverFile = path.join(appDir, 'server.ts');
    const swap = (find: string, replace: string): void => {
      const text = fs.readFileSync(serverFile, 'utf8');
      assert.equal(text.split(find).length, 2, find);
      fs.writeFileSync(serverFile, text.replace(find, () => replace));
    };
    swap('200,\n        { token, user: toPublicUser(user) },', '200,\n        { token, user: toPublicUser(user), hint: "see dept-read" },');
    swap('"/": { file: "index.html"', '"/js/deep/extra.js": { file: "js/deep/extra.js", contentType: "text/javascript" }, "/": { file: "index.html"');
    fs.mkdirSync(path.join(appDir, 'public', 'js', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'public', 'js', 'deep', 'extra.js'), '// meals-cap\n');
    const findings = scanSources(bugs, await serverSources(appDir, profile));
    has(findings, 'bug-id', 'dept-read', 'http');
    has(findings, 'bug-id', 'meals-cap', 'http');
    assert.equal(findings.filter((entry) => /to the sign-in of/.test(entry.label)).length, 3, 'one sign-in per demo account');
  });

  // The log, with an id that is otherwise one of ClearLedger's own words.
  const chatty = { id: 'x', patch: { file: 'server.ts', find: 'console.log("ClearLedger listening on "', replace: 'console.log("bug_id=date-window"); console.log("ClearLedger listening on "' } };
  await withOverlay({ bug: chatty, links: false }, async ({ appDir }) =>
    has(scanSources(bugs, await serverSources(appDir, profile)), 'bug-id', 'date-window', 'logs'));

  // The same text in other spellings, and ordinary words that are no leak.
  const scan = (text: string): string[] =>
    [...new Set(scanSources(bugs, [{ surface: 'http', label: 'x', text }]).map((entry) => `${entry.kind} ${entry.bug_id}`))];
  const line = bugOf('self-approval').patch.replace;
  assert.deepEqual(scan(JSON.stringify({ code: JSON.stringify(line) })), ['snippet self-approval'], 'the whole patch, escaped twice');
  assert.ok(scan(line.split('\n')[0].replaceAll('&', '&amp;').replaceAll('"', '&quot;')).includes('snippet self-approval'), 'one changed line as HTML');
  assert.deepEqual(scan('The self-approval block and the date-window hint, id="date-window-hint".'), []);
  assert.deepEqual(scan('{"mutant": "self-approval"}'), ['bug-id self-approval']);
  assert.deepEqual(scan('a dept-reading list'), []);
  assertNothingLeft('after the planted leaks');
});

test('sandbox: neither the agent jail nor the runner jail can read the seeded bugs', async () => {
  const dir = newFolder('jail');
  const workspaceDir = path.join(dir, 'workspace');
  const jobTmpDir = path.join(dir, 'job-tmp');
  const home = path.join(dir, 'agent-home');
  for (const folder of [path.join(workspaceDir, 'work'), path.join(workspaceDir, 'e2e', 'web'), jobTmpDir, home]) fs.mkdirSync(folder, { recursive: true });
  const declared = path.join(workspaceDir, 'work', 'declared.txt');
  fs.writeFileSync(declared, 'declared');
  const env = { PATH: process.env.PATH, HOME: jobTmpDir, TMPDIR: jobTmpDir };
  const agent: JailSpec = {
    kind: 'agent', workspaceDir, controlDir: controlDirFor(workspaceDir), jobTmpDir, opencodeHomeDir: home, repoRoot: ROOT,
    readSubpaths: ['work'], writeSubpaths: ['work'], networkMode: 'none', cwd: workspaceDir,
  };
  const probe = `
    const fs = require('node:fs');
    const read = (file) => { try { fs.readFileSync(file); return 'read'; } catch (error) { return error.code; } };
    const list = (dir) => { try { fs.readdirSync(dir); return 'read'; } catch (error) { return error.code; } };
    const [declared, key, folder] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ declared: read(declared), key: read(key), folder: list(folder) }));`;
  for (const [name, jail] of [['agent', agent], ['runner', runnerJailSpec(workspaceDir, jobTmpDir, env)]] as const) {
    const result = await runSandboxedCommand(selectSandboxBackend(), jail, process.execPath,
      ['-e', probe, declared, SEEDED_BUGS_FILE, path.dirname(SEEDED_BUGS_FILE)], env, { timeoutMs: 60_000 });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const seen = JSON.parse(result.stdout) as Record<string, string>;
    assert.equal(seen.declared, 'read', `${name}: the probe itself works`);
    for (const target of ['key', 'folder']) assert.ok(['EACCES', 'EPERM', 'ENOENT'].includes(seen[target]), `${name} ${target}: ${seen[target]}`);
  }
});

// ---------------------------------------------------------------- the validity mode

test('validity: the TAP reader and the verdicts', () => {
  const { tests, plan } = parseTap([
    'TAP version 13',
    '# Subtest: first \\# one', 'ok 1 - first \\# one', '  ---', '  duration_ms: 1', '  ...',
    '# Subtest: second', 'not ok 2 - second', '  ---', "  failureType: 'testCodeFailure'", '  error: |-', '    Expected values:', '    ', '    201 !== 400', '    ', "  code: 'ERR_ASSERTION'", '  ...',
    'not ok 3 - third', '  ---', "  error: 'it\\'s gone'", '  ...',
    'ok 4 - fourth # SKIP',
    '1..4',
  ].join('\n'));
  assert.deepEqual(tests, [
    { name: 'first # one', ok: true, skipped: false, error: '' },
    { name: 'second', ok: false, skipped: false, error: 'Expected values:\n\n201 !== 400' },
    { name: 'third', ok: false, skipped: false, error: "it's gone" },
    { name: 'fourth', ok: true, skipped: true, error: '' },
  ]);
  assert.equal(plan, 4);
  for (const header of ['|', '|-', '|+', '>', '>-', '>+']) {
    const block = parseTap(['not ok 1 - x', '  ---', `  error: ${header}`, '    201 !== 400', "  code: 'ERR_ASSERTION'", '  ...', '1..1'].join('\n'));
    assert.deepEqual([block.tests[0].error, block.plan], ['201 !== 400', 1], header);
  }

  const run = (entries: TapTest[], timedOut = false): TestFileRun => ({ status: 1, timedOut, tests: entries, plan: entries.length, output: '' });
  assert.equal(targetProblem(run(tests), ['second'], '201 !== 400'), null, 'later failures do not matter');
  assert.match(targetProblem(run(tests), ['second'], '^403') ?? '', /failed for another reason: Expected values/);
  assert.match(targetProblem(run(tests), ['third'], 'gone') ?? '', /an earlier test did not pass: second/);
  assert.match(targetProblem(run(tests), ['first # one'], 'x') ?? '', /survived the target test/);
  assert.match(targetProblem(run(tests), ['fifth'], 'x') ?? '', /did not run: fifth/);
  assert.match(targetProblem(run(tests, true), ['second'], '201') ?? '', /did not finish in time/);
  assert.match(targetProblem(run([tests[3]]), ['fourth'], 'x') ?? '', /was skipped/);

  assert.equal(cleanProblem({ ...run([tests[0]]), status: 0 }), null);
  assert.match(cleanProblem({ ...run([tests[0]]), status: 1 }) ?? '', /ended with 1/);
  assert.match(cleanProblem({ ...run([tests[0], tests[3]]), status: 0 }) ?? '', /skipped: fourth/);
  assert.match(cleanProblem({ ...run([]), status: 0 }) ?? '', /no test ran/);
});

test('validity: a run that a signal ended or whose output is cut off proves nothing', () => {
  const complete = ['ok 1 - first', 'not ok 2 - second', '  ---', '  error: |-', '    201 !== 400', '  ...', 'ok 3 - third', '1..3', '# tests 3', ''];
  const runOf = (lines: string[], status: number | null): TestFileRun => ({ ...parseTap(lines.join('\n')), status, timedOut: false, output: '' });
  assert.equal(targetProblem(runOf(complete, 1), ['second'], '201 !== 400'), null, 'the complete run shows the bug');
  assert.match(targetProblem(runOf(complete, null), ['second'], '201 !== 400') ?? '', /a signal ended the test run/);

  // The target test failed as expected in each of these, but the rest is missing.
  const cut = runOf(complete.slice(0, 6), 1);
  assert.deepEqual([cut.tests.length, cut.plan], [2, null]);
  assert.match(targetProblem(cut, ['second'], '201 !== 400') ?? '', /cut off: its plan is missing/);
  const short = runOf(complete.filter((line) => line !== 'ok 3 - third'), 1);
  assert.match(targetProblem(short, ['second'], '201 !== 400') ?? '', /not complete: 2 results, but a plan of 3/);

  // The plan of a nested test is not the plan of the run.
  assert.equal(parseTap('    ok 1 - inner\n    1..1\nok 1 - outer').plan, null);

  const passed = ['ok 1 - first', 'ok 2 - second', '1..2'];
  assert.equal(cleanProblem(runOf(passed, 0)), null);
  assert.match(cleanProblem(runOf(passed, null)) ?? '', /a signal ended the test run/);
  assert.match(cleanProblem(runOf(passed.slice(0, 2), 0)) ?? '', /its plan is missing/);
  assert.match(cleanProblem(runOf(['ok 1 - first', '1..2'], 0)) ?? '', /1 results, but a plan of 2/);
});

test('validity: a clean pass, one API bug and one Web bug; a bug that an earlier test notices is refused', async () => {
  const outDir = newFolder('validity');
  const report = await runValidity({ outDir, bugIds: ['meals-cap', 'web-budget-figure'], cleanFiles: ['test/smoke.test.ts'] });
  assert.equal(report.valid, true, JSON.stringify(report));
  assert.deepEqual(report.bugs.map((bug) => [bug.id, bug.surface, bug.valid]), [['meals-cap', 'api', true], ['web-budget-figure', 'web', true]]);
  assert.deepEqual([report.valid_bugs, report.total_bugs, report.registry_total_bugs], [2, 2, 15]);
  assert.deepEqual(report.clean.map((entry) => entry.passed), [true]);
  assert.deepEqual(readJson<ValidityReport>(outDir, 'validity.json'), report);
  const markdown = fs.readFileSync(path.join(outDir, 'validity.md'), 'utf8');
  assert.match(markdown, /bench-only/);
  assert.match(markdown, /NOT Entologiq's detection score/);
  assert.ok(!JSON.stringify(report).includes('kill_rate'));

  // The bug shows in both tests, but this one is not the first to notice it.
  const late: SeededBug = {
    ...bugOf('dept-read'),
    target_tests: [{ file: 'test/adversarial.test.ts', name: 'cross-department manager isolation on list, read, approve, reject and comment' }],
  };
  const refused = await runValidity({ outDir, registry: { bugs: [late], sha256: registry.sha256 }, cleanFiles: ['test/adversarial.test.ts'] });
  assert.equal(refused.valid, false);
  assert.match(refused.bugs[0].reason ?? '', /an earlier test did not pass: callers without read access/);
  assert.equal(readJson<ValidityReport>(outDir, 'validity.json').valid, false, 'the earlier result is replaced');
  await assert.rejects(runValidity({ outDir, bugIds: ['no-bug'] }), /unknown bug id\(s\): no-bug/);
  assert.deepEqual(fs.readdirSync(outDir), [], 'a run without a result leaves no old one');

  const late2 = await runValidity({ cleanFiles: ['test/smoke.test.ts'], bugIds: ['meals-cap'], timeoutMs: 1 });
  assert.equal(late2.valid, false);
  assert.match(late2.clean[0].reason ?? '', /did not finish in time/);
  assert.deepEqual(late2.bugs, [], 'no bug is judged after a failed clean copy');
  assertNothingLeft('after the validity runs');
  assert.equal(appTreeSha256(), appBefore);
});

// ---------------------------------------------------------------- the specs mode

const EXPENSE = "{ title: 'Team lunch', merchant: 'Corner Cafe', receiptRef: 'R-1', expenseDate: new Date().toISOString().slice(0, 10), ";
type Spec = { args: string; body: string[]; head?: string };
const SPECS: Record<string, Spec> = {
  'EXPENSES-001': {
    args: '',
    body: [
      "const token = await apiSignInAs('employee');",
      `const response = await apiCall('POST', '/api/expenses', { token, body: ${EXPENSE} category: 'meals', amountCents: 7501 } });`,
      "expect(response.status, 'EXPENSES-001.1.a a meals expense above the cap').toBe(400);",
    ],
  },
  'EXPENSES-002': {
    args: '{ page }',
    body: [
      "const token = await apiSignInAs('employee');",
      `const created = await apiCall('POST', '/api/expenses', { token, body: ${EXPENSE} category: 'office', amountCents: 2300 } });`,
      "await apiCall('POST', `/api/expenses/${created.body.id}/submit`, { token });",
      "const { body } = await apiCall('GET', '/api/budgets', { token });",
      "const { committedCents, pendingCents } = body.budgets.find((entry) => entry.department === 'Engineering');",
      'expect(pendingCents).toBeGreaterThan(0);',
      "const committed = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(committedCents / 100);",
      // Not `signInAs`: its "Work email" label also matches the hidden registration form.
      "await page.goto('/');",
      "await page.getByRole('listitem').filter({ hasText: 'Alice Chen' }).getByRole('button', { name: 'Use' }).click();",
      "await page.getByRole('button', { name: 'Sign in', exact: true }).click();",
      "await expect(page.getByTestId('dashboard-view').getByText(`${committed} committed of`), 'EXPENSES-002.1.a').toBeVisible({ timeout: 3000 });",
    ],
  },
  // Passes on the first clean run only: the test changes the imported file in between.
  'EXPENSES-003': { args: '', head: "import { state } from './.mock-state/state.ts';", body: ["expect(state, 'EXPENSES-003.1.a').toBe('first');"] },
  'EXPENSES-004': { args: '', body: ["expect('actual', 'EXPENSES-004.1.a').toBe('something else');"] },
};

function writeSpec(workspaceDir: string, id: string, { args, body, head }: Spec, name = 'check'): string {
  const file = path.join(workspaceDir, 'e2e', 'web', `${id.toLowerCase()}-${name}.spec.ts`);
  fs.writeFileSync(file, [
    `// case: ${id}`, '// tickets: [none]', `// name: ${id}`, '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "import { apiCall, apiSignInAs } from './support.ts';",
    ...(head ? [head] : []),
    `test('${id}', async (${args}) => {`, ...body.map((line) => `  ${line}`), '});', '',
  ].join('\n'));
  return file;
}

let sharedWorkspace = '';
/** One ClearLedger workspace with synthetic specs, as the pipeline would have left it. */
function specWorkspace(): string {
  if (sharedWorkspace) return sharedWorkspace;
  const workspaceDir = path.join(newFolder('specs'), 'ledger-run');
  initProjectWorkspace({ projectPath: PROJECT_FILE, workspaceDir });
  const web = path.join(workspaceDir, 'e2e', 'web');
  for (const [id, spec] of Object.entries(SPECS)) writeSpec(workspaceDir, id, spec);
  fs.mkdirSync(path.join(web, '.mock-state'), { recursive: true });
  setState(workspaceDir, 'first');
  return (sharedWorkspace = workspaceDir);
}
const setState = (workspaceDir: string, state: string): void =>
  fs.writeFileSync(path.join(workspaceDir, 'e2e', 'web', '.mock-state', 'state.ts'), `export const state = '${state}';\n`);

const STALE = ['kill-matrix.json', 'kill-matrix.md', 'kill-matrix.invalid.json'];
function staleOutDir(): string {
  const outDir = newFolder('matrix');
  for (const name of STALE) fs.writeFileSync(path.join(outDir, name), '{"kill_rate": 1, "stale": true}');
  return outDir;
}

/** The run must fail and leave only the invalid file, without a kill rate. */
async function invalidRun(opts: Omit<KillMatrixOptions, 'outDir' | 'workspaceDir'>, workspaceDir = specWorkspace()): Promise<{ error: Error; invalid: ClearLedgerKillMatrixInvalid }> {
  const outDir = staleOutDir();
  const error = await runClearLedgerKillMatrix({ workspaceDir, outDir, repeatClean: 1, ...opts }).then(
    () => assert.fail('the run must not succeed'),
    (cause: unknown) => cause as Error,
  );
  assert.deepEqual(fs.readdirSync(outDir), ['kill-matrix.invalid.json']);
  const text = fs.readFileSync(path.join(outDir, 'kill-matrix.invalid.json'), 'utf8');
  assert.doesNotMatch(text, /kill_rate|killed|stale/);
  assert.ok(!text.includes(base) && !text.includes(os.homedir()), 'no path of this machine');
  assertNothingLeft('after an invalid run');
  return { error, invalid: JSON.parse(text) as ClearLedgerKillMatrixInvalid };
}

test('specs: real kills are counted per surface; a flaky and an always failing case are excluded', async () => {
  const workspaceDir = specWorkspace();
  const outDir = staleOutDir();
  const accountsBefore = process.env.QA_TEST_CRED_EMPLOYEE_USER;
  const report = await runClearLedgerKillMatrix({
    workspaceDir,
    outDir,
    repeatClean: 2,
    bugIds: ['meals-cap', 'date-window', 'web-budget-figure'],
    onProgress: (message) => {
      if (message.startsWith('clean EXPENSES-003 1/2')) setState(workspaceDir, 'second');
    },
  });
  setState(workspaceDir, 'first');

  assert.deepEqual(report.stable_cases, ['EXPENSES-001', 'EXPENSES-002'], JSON.stringify(report.flaky_excluded));
  assert.deepEqual(report.flaky_excluded.map(({ case_id, reason, pass_count, fail_count }) => [case_id, reason, pass_count, fail_count]), [
    ['EXPENSES-003', 'failed 1 of 2 runs on the clean application', 1, 1],
    ['EXPENSES-004', 'failed 2 of 2 runs on the clean application', 0, 2],
  ]);
  assert.match(report.flaky_excluded[1].first_error_line ?? '', /EXPENSES-004\.1\.a/);
  assert.deepEqual(report.rows.map((row) => [row.bug_id, row.surface, row.killed_by]), [
    ['meals-cap', 'api', ['EXPENSES-001']],
    ['date-window', 'api', []],
    ['web-budget-figure', 'web', ['EXPENSES-002']],
  ]);
  assert.match(report.rows[0].kills[0].first_error_line ?? '', /EXPENSES-001\.1\.a a meals expense above the cap/);
  assert.match(report.rows[2].kills[0].first_error_line ?? '', /EXPENSES-002\.1\.a/);
  assert.deepEqual(report.per_surface, { api: { killed: 1, total: 2, kill_rate: 0.5 }, web: { killed: 1, total: 1, kill_rate: 1 } });
  assert.deepEqual([report.killed_bugs, report.total_bugs, report.kill_rate], [2, 3, 2 / 3]);
  assert.deepEqual([report.partial, report.registry_total_bugs, report.total_cases, report.infra_errors.length], [true, 15, 4, 0]);
  assert.equal(report.registry_sha256, registry.sha256);
  assert.equal(report.app_sha256, appBefore);
  assert.match(report.profile_sha256, /^[0-9a-f]{64}$/);

  assert.deepEqual(fs.readdirSync(outDir).sort(), ['kill-matrix.json', 'kill-matrix.md'], 'the stale invalid file is gone');
  assert.deepEqual(readJson<ClearLedgerKillMatrix>(outDir, 'kill-matrix.json'), report);
  assert.deepEqual(Object.keys(report.workspace), ['name', 'sha256']);
  assert.equal(report.workspace.name, 'ledger-run');
  for (const name of ['kill-matrix.json', 'kill-matrix.md']) {
    const text = fs.readFileSync(path.join(outDir, name), 'utf8');
    assert.match(text, /bench-only/);
    for (const secret of [base, os.homedir(), 'EmployeePass123!', 'alice@example.test']) assert.ok(!text.includes(secret), `${name}: ${secret}`);
  }
  const markdown = fs.readFileSync(path.join(outDir, 'kill-matrix.md'), 'utf8');
  assert.match(markdown, /\| api \| 1 \| 2 \| 50\.0% \|\n\| web \| 1 \| 1 \| 100\.0% \|\n\| total \| 2 \| 3 \| 66\.7% \|/);
  assert.match(markdown, /\| date-window \| api \| - \| - \|/);
  assert.match(markdown, /PARTIAL/);
  assert.equal(process.env.QA_TEST_CRED_EMPLOYEE_USER, accountsBefore, 'the test accounts are gone again');
  assertNothingLeft('after the matrix');
  assert.equal(appTreeSha256(), appBefore);
});

test('specs: without one stable case there is an error, not a kill rate of zero', async () => {
  const { error, invalid } = await invalidRun({ caseIds: ['EXPENSES-004'] });
  assert.match(error.message, /no stable case: EXPENSES-004 failed 1 of 1 runs/);
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.infra_error, undefined, 'the cases are to blame, not the infrastructure');
  assert.deepEqual(invalid.flaky_excluded?.map((entry) => entry.case_id), ['EXPENSES-004']);
});

test('specs: whatever breaks around the test voids the run', async () => {
  const breaking = (find: string, replace: string): SeededBug => ({ ...bugOf('meals-cap'), id: 'broken-server', patch: { file: 'server.ts', find, replace } });
  const route = 'if (pathname === "/api/expenses") {';
  const cases: Array<[string, SeededBug, string, RegExp]> = [
    ['the server dies', breaking(route, `${route} process.exit(7);`), 'server_crash', /exited with 7 during the run/],
    ['the server lives but does not answer', breaking(route, `${route} req.socket.destroy(); return;`), 'server_crash', /got no answer, which is no verdict on the application/],
    ['the page is gone', breaking('"/": { file: "index.html"', '"/": { file: "missing.html"'), 'preflight_failed', /bundle/],
  ];
  for (const [what, bug, code, message] of cases) {
    const { error, invalid } = await invalidRun({ caseIds: ['EXPENSES-001'], registry: { bugs: [bug], sha256: registry.sha256 } });
    assert.ok(error instanceof InfraError, `${what}: ${error.message}`);
    assert.equal(invalid.infra_error?.code, code, what);
    assert.match(invalid.infra_error?.message ?? '', message, what);
    assert.deepEqual([invalid.infra_error?.stage, invalid.infra_error?.bug_id, invalid.infra_error?.case_id], ['bug', 'broken-server', 'EXPENSES-001'], what);
    assert.equal(invalid.workspace?.name, 'ledger-run');
  }

  const slow = await invalidRun({ caseIds: ['EXPENSES-001'], bugIds: ['meals-cap'], caseTimeoutMs: 1 });
  assert.deepEqual([slow.invalid.infra_error?.code, slow.invalid.infra_error?.stage], ['run_timeout', 'clean']);

  const extra = path.join(specWorkspace(), 'e2e', 'web', 'expenses-005-empty.spec.ts');
  fs.writeFileSync(extra, '// case: EXPENSES-005\n// tickets: [none]\n// name: empty\n// tags: [regression]\nexport {};\n');
  try {
    const empty = await invalidRun({ caseIds: ['EXPENSES-005'], bugIds: ['meals-cap'] });
    assert.equal(empty.invalid.infra_error?.code, 'driver');
  } finally {
    fs.rmSync(extra);
  }
  assert.equal(appTreeSha256(), appBefore);
});

test('specs: a request without an answer voids the run wherever it shows, on a bug and on the clean copy', async () => {
  const workspaceDir = specWorkspace();
  const signIn = "const token = await apiSignInAs('employee');";
  const create = `const response = await apiCall('POST', '/api/expenses', { token, body: ${EXPENSE} category: 'office', amountCents: 2300 } });`;
  const creates = [signIn, create, "expect(response.status, 'the expense is created').toBe(201);"];
  const lists = [signIn, "const list = await apiCall('GET', '/api/expenses', { token });", "expect(list.status, 'the list opens').toBe(200);"];
  const files = [
    // Two specs of one case; the first one fails in an assertion only.
    writeSpec(workspaceDir, 'EXPENSES-006', { args: '', body: creates }, 'a-create'),
    writeSpec(workspaceDir, 'EXPENSES-006', { args: '', body: lists }, 'b-list'),
    // One spec whose first error is an assertion, and whose second one is not.
    writeSpec(workspaceDir, 'EXPENSES-007', { args: '', body: [creates[0], creates[1], creates[2].replace('expect(', 'expect.soft('), ...lists.slice(1)] }),
    // The same two orders on the clean copy.
    writeSpec(workspaceDir, 'EXPENSES-008', { args: '', body: ["expect('actual', 'an ordinary failure').toBe('other');"] }, 'a-assert'),
    writeSpec(workspaceDir, 'EXPENSES-008', { args: '', body: ["throw new Error('read ECONNRESET');"] }, 'b-drop'),
  ];
  const route = 'if (pathname === "/api/expenses") {';
  const refusal = 'if (method === "POST") { sendError(res, 400, "REFUSED", "No."); return; }';
  const bugWith = (id: string, replace: string): SeededBug => ({ ...bugOf('meals-cap'), id, patch: { file: 'server.ts', find: route, replace: `${route} ${replace}` } });
  try {
    // Without the lost request, the failed assertion of the first spec is a kill.
    const report = await runClearLedgerKillMatrix({
      workspaceDir, outDir: newFolder('matrix'), repeatClean: 1, caseIds: ['EXPENSES-006', 'EXPENSES-007'],
      registry: { bugs: [bugWith('refuses-all', refusal)], sha256: registry.sha256 },
    });
    assert.deepEqual(report.rows.map((row) => row.killed_by), [['EXPENSES-006', 'EXPENSES-007']]);
    assert.match(report.rows[0].kills[0].first_error_line ?? '', /the expense is created/);

    const dropping = bugWith('drops-lists', `${refusal} if (method === "GET") { req.socket.destroy(); return; }`);
    for (const id of ['EXPENSES-006', 'EXPENSES-007']) {
      const { error, invalid } = await invalidRun({ caseIds: [id], registry: { bugs: [dropping], sha256: registry.sha256 } });
      assert.ok(error instanceof InfraError, `${id}: ${error.message}`);
      assert.deepEqual([invalid.infra_error?.code, invalid.infra_error?.stage, invalid.infra_error?.case_id], ['server_crash', 'bug', id]);
      assert.match(invalid.infra_error?.message ?? '', /got no answer, which is no verdict/);
      assert.doesNotMatch(invalid.infra_error?.message ?? '', /the expense is created/, 'the message names the lost request');
    }

    // Never a flaky case: the healthy ones next to it would be scored as if nothing had happened.
    const clean = await invalidRun({ caseIds: ['EXPENSES-001', 'EXPENSES-008'], bugIds: ['meals-cap'] });
    assert.ok(clean.error instanceof InfraError, clean.error.message);
    assert.deepEqual([clean.invalid.infra_error?.code, clean.invalid.infra_error?.stage, clean.invalid.infra_error?.case_id], ['server_crash', 'clean', 'EXPENSES-008']);
    assert.match(clean.invalid.infra_error?.message ?? '', /read ECONNRESET/);
    assert.equal(clean.invalid.flaky_excluded, undefined);
  } finally {
    for (const file of files) fs.rmSync(file);
  }
});

test('specs: only a workspace that is known to be one of ClearLedger runs', async () => {
  const spec: Spec = { args: '', body: ['expect(1).toBe(1);'] };
  const refused = async (workspaceDir: string, expected: RegExp): Promise<void> => {
    writeSpec(workspaceDir, 'EXPENSES-001', spec);
    const { error, invalid } = await invalidRun({}, workspaceDir);
    assert.match(error.message, expected);
    assert.equal(invalid.workspace, null, 'refused before its specs were even listed');
  };
  const parent = newFolder('foreign');
  const project = (name: string, projectPath = PROJECT_FILE): string => {
    const workspaceDir = path.join(parent, name);
    initProjectWorkspace({ projectPath, workspaceDir });
    return workspaceDir;
  };
  const edit = (dir: string, file: string, change: (value: Record<string, unknown>) => void): void => {
    const value = readJson<Record<string, unknown>>(dir, file);
    change(value);
    fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
  };

  // A real TokenMart bench workspace, as it is written today and with an explicit mode.
  const bench = path.join(parent, 'bench');
  initWorkspace('baseline-clean', bench);
  await refused(bench, /no project workspace \(mode: none\)/);
  edit(controlDirFor(bench), 'meta.json', (meta) => { meta.mode = 'bench'; });
  await refused(bench, /no project workspace \(mode: "bench"\)/);

  // Another project that has the same application and the same case ids.
  const otherApp = path.join(newFolder('other-app'), 'app');
  fs.cpSync(APP_DIR, otherApp, { recursive: true, filter: (source) => path.basename(source) !== '.data' });
  const otherFile = path.join(otherApp, 'qa-project.yaml');
  fs.writeFileSync(otherFile, fs.readFileSync(otherFile, 'utf8').replace('project: clearledger\n', 'project: other-ledger\n'));
  await refused(project('other', otherFile), /not one of "clearledger": its stored profile names "other-ledger"/);

  // One missing or different mark is enough, and so is a folder without any.
  const noProfile = project('no-profile');
  fs.rmSync(path.join(controlDirFor(noProfile), 'profile.json'));
  await refused(noProfile, /its stored profile names no project/);
  const swapped = project('swapped');
  edit(path.join(swapped, 'inputs'), 'env-capabilities.json', (value) => { value.project = 'other-ledger'; });
  await refused(swapped, /its inputs\/env-capabilities\.json names "other-ledger"/);
  fs.rmSync(path.join(swapped, 'inputs', 'env-capabilities.json'));
  await refused(swapped, /its inputs\/env-capabilities\.json names no project/);
  const bare = path.join(parent, 'bare');
  fs.mkdirSync(path.join(bare, 'e2e', 'web'), { recursive: true });
  await refused(bare, /no project workspace \(mode: none\)/);

  assert.match((await invalidRun({}, project('no-specs'))).error.message, /no spec with a case id/, 'an own workspace gets past the check');
});

test('specs: a workspace or control folder behind a link, in the repository or around it is refused', async () => {
  const outDir = newFolder('out');
  const refuses = async (workspaceDir: string, expected: RegExp): Promise<void> => {
    await assert.rejects(runClearLedgerKillMatrix({ workspaceDir, outDir }), expected, workspaceDir);
    assert.deepEqual(fs.readdirSync(outDir), [], 'nothing is written');
  };
  for (const inside of [ROOT, path.join(ROOT, 'v2'), path.join(ROOT, '..ws'), path.join(ROOT, '..ws', 'deeper')]) {
    await refuses(inside, /--workspace must be outside the repository/);
  }
  await refuses(path.dirname(ROOT), /--workspace must be outside the repository and must not contain it/);
  await refuses(path.join(base, 'none'), /--workspace must be an existing folder/);
  const links = newFolder('link');
  fs.writeFileSync(path.join(links, 'file'), '');
  await refuses(path.join(links, 'file'), /--workspace must be an existing folder/);

  const own = specWorkspace();
  fs.symlinkSync(own, path.join(links, 'ws'));
  await refuses(path.join(links, 'ws'), /--workspace must not be a symlink or lie behind one/);
  fs.symlinkSync(path.dirname(own), path.join(links, 'parent'));
  await refuses(path.join(links, 'parent', path.basename(own)), /--workspace must not be a symlink or lie behind one/);
  fs.symlinkSync(path.dirname(path.dirname(own)), path.join(links, 'ancestor'));
  await refuses(path.join(links, 'ancestor', path.relative(path.dirname(path.dirname(own)), own)), /--workspace must not be a symlink or lie behind one/);
  fs.mkdirSync(path.join(links, 'real'));
  fs.symlinkSync(controlDirFor(own), controlDirFor(path.join(links, 'real')));
  await refuses(path.join(links, 'real'), /the control folder of --workspace must not be a symlink or lie behind one/);

  // The link of the system itself, such as macOS's `/var`, is no reason to refuse.
  const viaSystemLink = systemLinkTo(own);
  if (viaSystemLink) assert.match((await invalidRun({ bugIds: ['no-bug'] }, viaSystemLink)).error.message, /unknown bug id/);
});

test('specs: results never go into the workspace or its control folder, whatever the name or the letter case', async () => {
  const bare = newFolder('bare');
  const control = controlDirFor(bare);
  const anyCase = process.platform === 'darwin' || process.platform === 'win32';
  const upper = (dir: string): string => path.join(path.dirname(dir), path.basename(dir).toUpperCase());
  const cases: Array<[string, RegExp]> = [
    [path.join(bare, 'out'), /outside the workspace/],
    [path.join(bare, '..out'), /outside the workspace/],
    // The control folder does not exist yet: the run must not create it.
    [control, /outside the control folder/],
    [path.join(control, 'sub'), /outside the control folder/],
    [path.join(control, '..out'), /outside the control folder/],
    ...(anyCase
      ? [[path.join(upper(bare), 'out'), /outside the workspace/], [path.join(upper(control), 'sub'), /outside the control folder/]] as Array<[string, RegExp]>
      : []),
  ];
  for (const [outDir, expected] of cases) {
    await assert.rejects(runClearLedgerKillMatrix({ workspaceDir: bare, outDir }), expected, outDir);
    assert.ok(!fs.existsSync(outDir), outDir);
  }
  assert.ok(!fs.existsSync(control));
  assert.deepEqual(fs.readdirSync(bare), []);

  // The same with a control folder that exists, and a sibling that only starts like it.
  const existing = controlDirFor(specWorkspace());
  for (const name of ['out', '..out']) {
    await assert.rejects(runClearLedgerKillMatrix({ workspaceDir: specWorkspace(), outDir: path.join(existing, name) }), /outside the control folder/);
    assert.ok(!fs.existsSync(path.join(existing, name)));
  }
  assert.equal(prepareOutDir(`${control}-results`, [], [['workspace', bare], ['control folder', control]]), `${control}-results`);
});

test('specs: the invalid file holds no test password and no path of the results folder', async () => {
  const outDir = newFolder('matrix');
  const typed = systemLinkTo(outDir) ?? outDir;
  const passwords = ['EmployeePass123!', 'ManagerPass123!', 'FinancePass123!'];
  const run = runClearLedgerKillMatrix({
    workspaceDir: specWorkspace(), outDir: typed, repeatClean: 1, caseIds: ['EXPENSES-004'],
    onProgress: () => {
      throw new Error(`cannot write ${outDir}/a or ${typed}/b: \x1b[31mEmployee\x1b[39mPass123!, ${passwords.join(', ')}, ${encodeURIComponent(passwords[0])}`);
    },
  });
  await assert.rejects(run, /cannot write/);
  const text = fs.readFileSync(path.join(outDir, 'kill-matrix.invalid.json'), 'utf8');
  for (const secret of [...passwords, 'Pass123', outDir, typed, base]) assert.ok(!text.includes(secret), secret);
  assert.match((JSON.parse(text) as ClearLedgerKillMatrixInvalid).error, /^cannot write <out>\/a or <out>\/b: \[REDACTED/);
  assertNothingLeft('after a run that could not write');
});

test('specs: a wrong selection and a patch that no longer fits stop the run first', async () => {
  assert.match((await invalidRun({ bugIds: ['no-bug'] })).error.message, /unknown bug id\(s\): no-bug/);
  assert.match((await invalidRun({ caseIds: ['NONE-001'] })).error.message, /unknown case id\(s\): NONE-001/);
  assert.match((await invalidRun({ bugIds: [] })).error.message, /at least one case and one bug/);
  assert.match((await invalidRun({ repeatClean: 0 })).error.message, /--repeat-clean/);
  const unfit: SeededBug = { ...bugOf('meals-cap'), patch: { file: 'server.ts', find: 'gone', replace: 'x' } };
  assert.match((await invalidRun({ registry: { bugs: [unfit], sha256: registry.sha256 } })).error.message, /does not occur exactly once: meals-cap/);
});

// ---------------------------------------------------------------- the command

test('paths: a name that starts with two dots is an ordinary name', () => {
  const parent = path.join(base, 'parent');
  for (const inside of ['', 'a', '..leak', '..out/deeper', '...']) assert.equal(isInside(parent, path.join(parent, inside)), true, inside);
  for (const outside of ['..', '../parent-2', '../..', '../..leak']) assert.equal(isInside(parent, path.join(parent, outside)), false, outside);
});

test('output folder: links are refused, and report lines hold no path and no secret', () => {
  const dir = newFolder('outputs');
  const dotted = path.join(ROOT, `..out-${process.pid}`);
  try {
    for (const inside of [ROOT, path.join(ROOT, 'v2', 'out'), dotted, path.join(dotted, 'deeper')]) {
      assert.throws(() => prepareOutDir(inside, []), /outside the repository/, inside);
    }
    assert.ok(!fs.existsSync(dotted));
  } finally {
    fs.rmSync(dotted, { recursive: true, force: true }); // Only there when the check is broken.
  }
  assert.throws(() => prepareOutDir(path.join(SEEDED_BUGS_FILE, 'out'), []), /must be a folder, not a file/);
  fs.symlinkSync(dir, path.join(dir, 'link'));
  assert.throws(() => prepareOutDir(path.join(dir, 'link'), []), /must not be a symlink/);
  assert.throws(() => prepareOutDir(path.join(dir, 'link', 'deeper'), []), /lie behind one/);
  const victim = path.join(dir, 'victim.json');
  fs.writeFileSync(victim, 'keep');
  const out = prepareOutDir(path.join(dir, 'new', 'out'), []);
  fs.symlinkSync(victim, path.join(out, 'validity.json'));
  assert.throws(() => prepareOutDir(out, ['validity.json']), /symlink/);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');

  const text = `\x1b[31mfailed\x1b[0m in ${ROOT}/v2/cli.ts,\n ${os.homedir()}/x and ${dir}/ws/e2e`;
  assert.equal(reportLine(text, { [`${dir}/ws`]: '<workspace>' }), 'failed in <repo>/v2/cli.ts, <home>/x and <workspace>/e2e');
  assert.equal(reportLine('x'.repeat(400)).length, 301);
});

test('command line: both modes parse, and a failed run exits with 1', () => {
  assert.deepEqual(parseKillMatrixArgs(['--mode', 'validity', '--out-dir', 'out']), { mode: 'validity', outDir: 'out', json: false });
  assert.deepEqual(
    parseKillMatrixArgs(['--mode', 'specs', '--workspace', 'ws', '--bug', 'a', 'b', '--case', 'c', '--out-dir', 'out', '--bug', 'd', '--repeat-clean', '5', '--json']),
    { mode: 'specs', workspaceDir: 'ws', outDir: 'out', repeatClean: 5, bugIds: ['a', 'b', 'd'], caseIds: ['c'], json: true },
  );
  const refuses = (args: string[], expected: RegExp): void => assert.throws(() => parseKillMatrixArgs(args), expected, args.join(' '));
  refuses(['--mode', 'validity'], /--out-dir is required/);
  refuses(['--mode', 'other', '--out-dir', 'out'], /--mode must be/);
  refuses(['--mode', 'specs', '--out-dir', 'out'], /needs --workspace/);
  refuses(['--mode', 'validity', '--out-dir', 'out', '--bug', 'a'], /takes no --bug/);
  refuses(['--mode', 'specs', '--workspace', 'ws', '--out-dir', 'out', 'stray'], /unexpected argument: stray/);
  refuses(['--mode', 'specs', '--workspace', 'ws', '--out-dir', 'out', '--repeat-clean', '0'], /positive integer/);

  const outDir = staleOutDir();
  const run = spawnSync(process.execPath, [CLI, '--mode', 'specs', '--workspace', specWorkspace(), '--out-dir', outDir, '--case', 'EXPENSES-004', '--repeat-clean', '1', '--json'], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /no stable case/);
  assert.deepEqual(fs.readdirSync(outDir), ['kill-matrix.invalid.json']);
  assertNothingLeft('after the command');
});

test('command line: an interrupted run stops its processes, removes its copies and leaves no result', async () => {
  const runs: Array<[string, string[]]> = [
    ['clean copy: test/smoke.test.ts', ['--mode', 'validity']],
    ['clean EXPENSES-001 1/3', ['--mode', 'specs', '--workspace', specWorkspace()]],
  ];
  for (const [marker, args] of runs) {
    const outDir = staleOutDir();
    const child = spawn(process.execPath, [CLI, ...args, '--out-dir', outDir], { stdio: ['ignore', 'ignore', 'pipe'] });
    let progress = '';
    const ended = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (!progress.includes(marker) && (progress += chunk).includes(marker)) child.kill('SIGTERM');
    });
    assert.equal(await ended, 143, progress);
    assert.ok(!fs.existsSync(path.join(outDir, 'validity.json')));
    if (args[1] === 'specs') assert.deepEqual(fs.readdirSync(outDir), [], 'the results of the run before are gone too');
    // A browser that lost its parent needs a moment to end.
    const deadline = Date.now() + 10_000;
    while (ownProcesses().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(ownProcesses(), []);
    // The shared spec runner keeps its own `qa-*` folders when it is interrupted.
    assert.deepEqual(leftovers().filter((name) => /^cl-(?:app|data)-/.test(name)), []);
  }
});
