import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoWorkspaceSymlinkEscape,
  buildOpenCodeSandboxProfile,
  buildRunnerSandboxProfile,
  isSandboxExecAvailable,
} from '../adapters/sandbox.ts';
import { createEgressProxy, type EgressAuditEntry } from '../broker/egress-proxy.ts';
import { acquireNodeModules, releaseNodeModules, buildRunnerEnv, lintSpecFile } from '../broker/tools.ts';
import { checkAndBuildAreaMapping } from '../orchestrator/mapping.ts';
import { analyzeSpecFile } from '../orchestrator/mapping-ast.ts';
import { checkAreaCasesGate, checkAutomationAreaGate, checkStatementPartsCoverage, checkWatchGate, runVerifyGate } from '../orchestrator/gates.ts';
import { executeLiveWebSuite } from '../orchestrator/runner.ts';
import { initWorkspace, type WorkspaceMeta } from '../orchestrator/workspace.ts';
import { defaultPageTextCollector } from '../orchestrator/engine.ts';
import { buildOpenCodePermissions, loadRolesManifest } from '../roles.ts';
import { OpenCodeAdapter } from '../adapters/opencode.ts';
import { ROOT } from '../../control/lib.ts';
import type { CaseCheckItem, StatementPart, TestCase } from '../schemas.ts';

// Every temp folder a test makes is removed by the test that made it.
function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function workspace(prefix = 'v2-midpoint-'): string {
  const root = tempDir(prefix);
  fs.mkdirSync(path.join(root, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app-facts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app-facts', 'testids.json'), JSON.stringify({ static: ['ok'], dynamic: [] }));
  return root;
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

function writeSpec(ws: string, body: string, name = 'sign-in-001.spec.ts'): string {
  const rel = `e2e/web/${name}`;
  fs.writeFileSync(path.join(ws, rel), [
    '// case: sign-in-001',
    '// tickets: [none]',
    '// name: midpoint',
    '// tags: [regression]',
    "import { expect, test } from '@playwright/test';",
    body,
    '',
  ].join('\n'));
  return rel;
}

function caseWith(itemId = 'sign-in-001.1.a'): TestCase {
  const item: CaseCheckItem = { id: itemId, kind: 'expectation', text: 'expected', source: 'TM-104 AC1', expected_kind: 'literal', expected_value: 3 };
  return {
    id: 'sign-in-001',
    title: 'midpoint',
    type: 'regression',
    suite: 'regression',
    group: 'sign-in',
    tickets: ['TM-104'],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'the check can fail',
    steps: [{ kind: 'check', action: 'check', sources: ['TM-104 AC1'], items: [item] }],
  };
}

function automationOut(specPath: string, caseId = 'sign-in-001') {
  return {
    kind: 'web' as const,
    area: 'sign-in',
    specs: [{ case_id: caseId, spec_path: specPath, state: 'verified' as const, evidence: 'fixture', checked_rules: [] }],
  };
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const AST_SPEC_HEADER = '// case: sign-in-001\n// tickets: [none]\n// name: ast\n// tags: [regression]\n';
function errorRules(ws: string, name: string, body: string, expected?: CaseCheckItem['expected_value']) {
  const file = path.join(ws, 'e2e', 'web', name);
  fs.writeFileSync(file, `${AST_SPEC_HEADER}${body}\n`);
  const items: CaseCheckItem[] = expected === undefined
    ? []
    : [{ id: 'sign-in-001.1.a', kind: 'expectation', text: 'x', source: 'x', expected_kind: 'literal', expected_value: expected }];
  const analysis = analyzeSpecFile(file, ws, items, 'sign-in-001');
  return {
    rules: analysis.findings.filter((f) => f.severity === 'error').map((f) => f.rule),
    found: analysis.expectedValueFound.get('sign-in-001.1.a'),
  };
}

// ------------------------------------------------------------------ symlink checks

test('workspace symlink checks reject live, dangling, and canonical-spelled links before any grant', () => {
  const ws = workspace();
  const runnerTmp = tempDir('runner-tmp-');
  const outside = tempDir('outside-');
  try {
    // 1. A live link at a granted runner write path.
    fs.symlinkSync(outside, path.join(ws, 'e2e', 'web', '.mock-state'));
    assert.throws(
      () => assertNoWorkspaceSymlinkEscape(ws, [path.join(ws, 'e2e', 'web', '.mock-state', 'deeper', 'file.txt')]),
      /refusing symlink inside workspace sandbox path/,
    );
    assert.throws(
      () => buildRunnerSandboxProfile({ workspaceDir: ws, jobTmpDir: runnerTmp }),
      /refusing symlink inside workspace sandbox path/,
    );
    fs.unlinkSync(path.join(ws, 'e2e', 'web', '.mock-state'));

    // 2. A dangling link (existsSync is false for it) is still a link.
    fs.symlinkSync(path.join(outside, 'not-created-yet'), path.join(ws, 'results'));
    assert.throws(() => assertNoWorkspaceSymlinkEscape(ws, [path.join(ws, 'results')]), /refusing symlink/);
    fs.unlinkSync(path.join(ws, 'results'));

    // 3. The same workspace spelled through its real path is checked too.
    const realWs = fs.realpathSync(ws);
    fs.symlinkSync(outside, path.join(ws, 'work'));
    assert.throws(() => assertNoWorkspaceSymlinkEscape(ws, [path.join(realWs, 'work', 'cases', 'a.json')]), /refusing symlink/);

    // 4. The OpenCode profile refuses a granted workspace path under a link,
    //    which canonical() would otherwise turn into a grant on its target.
    assert.throws(
      () => buildOpenCodeSandboxProfile({
        workspaceDir: ws,
        controlDir: outside,
        jobTmpDir: runnerTmp,
        opencodeHomeDir: runnerTmp,
        allowNodeModulesAndPlaywright: false,
        workspaceWriteLiterals: [path.join(ws, 'work', 'cases', 'sign-in.json')],
      }),
      /refusing symlink/,
    );
    fs.unlinkSync(path.join(ws, 'work'));

    // 5. Plain folders and paths that do not exist yet pass.
    assert.doesNotThrow(() => assertNoWorkspaceSymlinkEscape(ws, [path.join(ws, 'results', 'new', 'file.json'), path.join(ws, 'e2e', 'web')]));
    assert.doesNotThrow(() => buildRunnerSandboxProfile({ workspaceDir: ws, jobTmpDir: runnerTmp }));
  } finally {
    cleanup(ws, runnerTmp, outside);
  }
});

test('node_modules leases are reference counted, keep a pre-existing folder, and tolerate a dangling link', () => {
  const ws = workspace();
  const existing = workspace();
  const dangling = workspace();
  const jobTmp = tempDir('job-tmp-');
  try {
    const link = path.join(ws, 'node_modules');
    const first = acquireNodeModules(ws);
    const second = acquireNodeModules(ws);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    releaseNodeModules(first);
    assert.equal(fs.existsSync(link), true, 'the link stays while a lease is open');
    releaseNodeModules(second);
    assert.equal(fs.existsSync(link), false, 'the last release removes the link it created');

    // A folder that was there before the first lease is never removed.
    fs.mkdirSync(path.join(existing, 'node_modules'));
    releaseNodeModules(acquireNodeModules(existing));
    assert.equal(fs.statSync(path.join(existing, 'node_modules')).isDirectory(), true);

    // A dangling link counts as present: no EEXIST throw, and it is left alone.
    fs.symlinkSync(path.join(dangling, 'gone'), path.join(dangling, 'node_modules'));
    const lease = acquireNodeModules(dangling);
    releaseNodeModules(lease);
    assert.equal(fs.lstatSync(path.join(dangling, 'node_modules')).isSymbolicLink(), true);

    const env = buildRunnerEnv(ws, jobTmp);
    assert.equal(env.PW_OUTPUT_DIR, path.join(jobTmp, 'pw-output'));
  } finally {
    cleanup(ws, existing, dangling, jobTmp);
  }
});

// ------------------------------------------------------------------ automation gate and spec lint

test('automation gate lints specs and agent helpers once, but never flags the protected support.ts', () => {
  const ws = workspace();
  try {
    // The real harness calls /admin/ and sets service modes; specs import it.
    fs.copyFileSync(path.join(ROOT, 'e2e', 'web', 'support.ts'), path.join(ws, 'e2e', 'web', 'support.ts'));
    const supportImport = "import { signIn } from './support.ts';";
    const clean = writeSpec(ws, [
      supportImport,
      "test('clean', async () => {",
      "  await expect(page.getByTestId('ok'), 'sign-in-001.1.a').toHaveCount(3);",
      '});',
    ].join('\n'));
    const c = caseWith();
    const cleanGate = checkAutomationAreaGate(automationOut(clean), [c], ws);
    assert.equal(cleanGate.ok, true, cleanGate.errors.join('\n'));
    assert.equal(lintSpecFile(ws, clean, [c]).problems.length, 0);

    // An agent helper is scanned like the spec, through a second helper and a
    // cyclic import, for every text rule (forbidden calls, modes, test ids).
    fs.mkdirSync(path.join(ws, 'e2e', 'web', 'lib'));
    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'lib', 'index.ts'), "import '../helper.ts';\nexport const viaDir = 1;\n");
    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'helper.ts'), [
      "import { viaDir } from './lib';",
      "export const bad = '/admin/flags';",
      "export const mode = () => withPaymentMode('bogus', async () => {});",
      "export const el = (page: any) => page.getByTestId('not-a-real-id');",
    ].join('\n'));
    const dirty = writeSpec(ws, [
      supportImport,
      "import './lib';",
      "test('bad', async () => {",
      "  await withPaymentMode('none', async () => expect(page.getByTestId('ok'), 'sign-in-001.1.a').toHaveCount(3));",
      '});',
    ].join('\n'));
    const gate = checkAutomationAreaGate(automationOut(dirty), [c], ws);
    assert.equal(gate.ok, false);
    const has = (needle: string) => gate.errors.filter((e) => e.includes(needle)).length;
    assert.equal(has("withPaymentMode('none') is not allowed"), 1, gate.errors.join('\n'));
    assert.equal(has('/admin/ calls are not allowed (imported helper e2e/web/helper.ts)'), 1, gate.errors.join('\n'));
    assert.equal(has('payment mode "bogus" is invalid (imported helper e2e/web/helper.ts)'), 1, gate.errors.join('\n'));
    assert.equal(has('selector "not-a-real-id" is not in app facts (imported helper e2e/web/helper.ts)'), 1, gate.errors.join('\n'));
    assert.equal(has('support.ts'), 0, 'the protected harness is never reported');
    assert.equal(has('escapes e2e/web'), 0, 'a folder import that resolves to index.ts is not an escape');

    // A helper outside e2e/web is refused, and a broken header fails the gate.
    fs.writeFileSync(path.join(ws, 'outside.ts'), 'export const x = 1;\n');
    const escaping = writeSpec(ws, [
      "import { x } from '../../outside.ts';",
      "test('esc', async () => { await expect(page.getByTestId('ok'), 'sign-in-001.1.a').toHaveCount(x + 2); });",
    ].join('\n'));
    assert.ok(checkAutomationAreaGate(automationOut(escaping), [c], ws).errors.some((e) => e.includes('imported helper escapes e2e/web: ../../outside.ts')));
    fs.writeFileSync(path.join(ws, clean), fs.readFileSync(path.join(ws, clean), 'utf8').replace('// tags: [regression]', '// tags: []'));
    assert.ok(checkAutomationAreaGate(automationOut(clean), [c], ws).errors.some((e) => e.includes('tags header is missing') || e.includes('tags must not be empty')));
  } finally {
    cleanup(ws);
  }
});

test('automation gate rejects invalid, shared, and symlinked spec paths without repeating the lint', () => {
  const ws = workspace();
  const outside = tempDir('outside-spec-');
  try {
    const c = caseWith();
    const other: TestCase = { ...caseWith('sign-in-002.1.a'), id: 'sign-in-002' };
    const bad = checkAutomationAreaGate(automationOut('e2e/web/../escape.spec.ts'), [c], ws);
    assert.ok(bad.errors.some((e) => e.includes('invalid spec_path')));

    const rel = writeSpec(ws, "test('a', async () => { await expect(page.getByTestId('ok'), 'sign-in-001.1.a').toHaveCount(3); });");
    const shared = checkAutomationAreaGate({
      kind: 'web',
      area: 'sign-in',
      specs: [
        { case_id: 'sign-in-001', spec_path: rel, state: 'verified', evidence: 'x', checked_rules: [] },
        { case_id: 'sign-in-002', spec_path: rel, state: 'verified', evidence: 'x', checked_rules: [] },
      ],
    }, [c, other], ws);
    assert.ok(shared.errors.some((e) => e.includes('is shared by cases sign-in-001 and sign-in-002')));

    // A spec that is a link to a file outside e2e/web is refused once and its
    // target is never parsed (its text would come back in gate errors).
    const target = path.join(outside, 'secret.ts');
    fs.writeFileSync(target, "// case: sign-in-001\nexpect(x, 'sign-in-001.9.z').toBe('TARGET-TEXT');\n");
    fs.symlinkSync(target, path.join(ws, 'e2e', 'web', 'sign-in-001-link.spec.ts'));
    const linked = checkAutomationAreaGate(automationOut('e2e/web/sign-in-001-link.spec.ts'), [c], ws);
    assert.equal(linked.ok, false);
    assert.equal(linked.errors.filter((e) => e.includes('sign-in-001-link.spec.ts')).length, 1, linked.errors.join('\n'));
    assert.equal(linked.errors.some((e) => e.includes('TARGET-TEXT') || e.includes('sign-in-001.9.z')), false, linked.errors.join('\n'));
  } finally {
    cleanup(ws, outside);
  }
});

// ------------------------------------------------------------------ egress proxy

function proxyRequest(port: number, header?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(port, '127.0.0.1', () => {
      socket.write(`CONNECT localhost:1 HTTP/1.1\r\nHost: localhost:1\r\n${header ? `Proxy-Authorization: ${header}\r\n` : ''}\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => { data += String(chunk); });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

function resetAfterConnect(port: number): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.createConnection(port, '127.0.0.1', () => {
      socket.write('CONNECT localhost:1 HTTP/1.1\r\nHost: localhost:1\r\n\r\n');
      socket.resetAndDestroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve());
  });
}

test('egress proxy authenticates CONNECT, audits refusals without the token, and survives client resets', async () => {
  const events: EgressAuditEntry[] = [];
  const token = 'midpoint-proxy-token';
  const proxy = createEgressProxy({ job: 'midpoint', allowedHosts: ['localhost'], allowedPorts: [1], authToken: token, onEvent: (e) => events.push(e) });
  const address = await proxy.listen();
  try {
    assert.match(await proxyRequest(address.port), /^HTTP\/1\.1 407/);
    assert.match(await proxyRequest(address.port, `Basic ${Buffer.from('job:wrong').toString('base64')}`), /^HTTP\/1\.1 407/);
    assert.match(await proxyRequest(address.port, `Basic ${Buffer.from(`job:${token}x`).toString('base64')}`), /^HTTP\/1\.1 407/);
    const authed = `${Buffer.from(`job:${token}`).toString('base64')}`;
    assert.match(await proxyRequest(address.port, `Basic ${authed}`), /^HTTP\/1\.1 (200|502)/);
    assert.match(await proxyRequest(address.port, `basic ${authed}`), /^HTTP\/1\.1 (200|502)/, 'the scheme name is case-insensitive');
    const refused = events.filter((e) => e.reason === 'proxy authentication required');
    assert.equal(refused.length, 3);
    assert.equal(JSON.stringify(events).includes(token), false, 'the token never reaches the audit log');

    // A client that resets right after a refused CONNECT used to raise an
    // unhandled socket error in the host process.
    for (let i = 0; i < 25; i += 1) await resetAfterConnect(address.port);
    assert.match(await proxyRequest(address.port, `Basic ${authed}`), /^HTTP\/1\.1 (200|502)/, 'the proxy still serves after resets');
  } finally {
    await proxy.close();
  }
});

test('OpenCode profile protects harness files after the e2e/web grant and can narrow loopback ports', () => {
  const ws = workspace();
  const ctrl = tempDir('ctrl-');
  const jobTmp = tempDir('job-');
  const home = tempDir('home-');
  try {
    const profile = buildOpenCodeSandboxProfile({
      workspaceDir: ws,
      controlDir: ctrl,
      jobTmpDir: jobTmp,
      opencodeHomeDir: home,
      allowNodeModulesAndPlaywright: false,
      workspaceWriteSubpaths: [path.join(ws, 'e2e', 'web')],
      allowedLoopbackPorts: [5678, 1234, 1234],
    });
    const lines = profile.split('\n');
    const grant = lines.findIndex((l) => l.startsWith('(allow file-write* (subpath') && l.endsWith(`${path.join('e2e', 'web')}"))`));
    assert.ok(grant >= 0);
    for (const rel of ['support.ts', 'playwright.config.ts', 'README.md']) {
      const deny = lines.findIndex((l) => l === `(deny file-write* (literal "${path.join(fs.realpathSync(ws), 'e2e', 'web', rel)}"))`);
      assert.ok(deny > grant, `${rel} deny must come after the e2e/web grant (Seatbelt: last match wins)`);
    }
    assert.deepEqual(lines.filter((l) => l.includes('remote tcp')), [
      '(allow network-outbound (remote tcp "localhost:1234"))',
      '(allow network-outbound (remote tcp "localhost:5678"))',
    ]);
    assert.doesNotMatch(profile, /remote ip "localhost:\*"/);
  } finally {
    cleanup(ws, ctrl, jobTmp, home);
  }
});

// ------------------------------------------------------------------ area and watch gates

test('statement parts keep the symbols that change a rule: comparisons, percent, and currency', () => {
  const part = (text: string): StatementPart[] => [{ part_id: 'p', kind: 'testable', text }];
  const same = (statement: string, text: string) => checkStatementPartsCoverage('x', statement, part(text));
  assert.deepEqual(same('value must be > 0%', 'value must be > 0%'), []);
  assert.notDeepEqual(same('value must be > 0%', 'value must be < 0%'), [], '> and < differ');
  assert.notDeepEqual(same('value must be >= 10', 'value must be <= 10'), [], '>= and <= differ');
  assert.notDeepEqual(same('value must be ≥ 10', 'value must be ≤ 10'), [], '≥ and ≤ differ');
  assert.notDeepEqual(same('price is $5', 'price is €5'), [], 'currency symbols differ');
  assert.notDeepEqual(same('discount is -5', 'discount is 5'), [], 'a sign is part of the number');
  const percent = same('discount is 10%', 'discount is 10');
  assert.ok(percent.some((e) => e.includes('uncovered text left out of parts: "%"')), percent.join('\n'));
  assert.deepEqual(same('total USD 10.83 stays', 'total USD 10.83 stays'), []);
});

test('area gate expands a bare ticket to its ACs, enforces schema v2 when asked, and watcher aliases are merged', () => {
  const inventory = [
    { id: 'TM-104 AC1', file: 'tracker', text: 'value must be > 0%' },
    { id: 'TM-104 AC2', file: 'tracker', text: 'value must be < 10' },
    { id: 'TM-1040 AC1', file: 'tracker', text: 'another ticket' },
  ];
  const statements = inventory.slice(0, 2);
  const group = [{ id: 'g', area: 'sign-in', title: 'g', inputs: ['TM-104'], test_types: ['regression' as const], why: 'w' }];
  const raw = {
    schema_version: 2,
    area: 'sign-in',
    statement_parts: statements.map((s, i) => ({ statement_id: s.id, parts: [{ part_id: `p${i}`, kind: 'testable' as const, text: s.text, rule_ids: [`${s.id}-R${i + 1}`] }] })),
    rules: statements.map((s, i) => ({ rule_id: `${s.id}-R${i + 1}`, source: s.id, condition: 'c', expected: 'e' })),
    cases: [{ id: 'sign-in-001', title: 'c', type: 'regression' as const, suite: 'regression' as const, group: 'g', tickets: [], status: 'ready' as const, covers_rules: [`${statements[0].id}-R1`, `${statements[1].id}-R2`], can_fail_rationale: 'r', steps: [{ kind: 'check' as const, action: 'a', expected: 'e', sources: [statements[0].id], items: [{ id: 'sign-in-001.1.a', kind: 'expectation' as const, text: 'e', source: statements[0].id, expected_kind: 'literal' as const, expected_value: 3 }] }] }],
    clarifications: [],
  };
  const keys = new Set(['TM-104', 'TM-1040']);
  const areaResult = checkAreaCasesGate(raw, group, inventory, keys);
  assert.equal(areaResult.ok, true, areaResult.errors.join('; '));
  // Dropping AC2 from the decomposition is caught through the bare TM-104
  // input; TM-1040 is a different ticket and is not pulled in.
  const missingAc2 = checkAreaCasesGate({ ...raw, statement_parts: raw.statement_parts.slice(0, 1) }, group, inventory, keys);
  assert.ok(missingAc2.errors.some((e) => e.includes('input "TM-104 AC2" has no statement_parts entry')), missingAc2.errors.join('; '));
  assert.equal(missingAc2.errors.some((e) => e.includes('TM-1040')), false);
  assert.equal(checkAreaCasesGate({ ...raw, schema_version: undefined }, group, inventory, keys, { requireV2: true }).ok, false);
  assert.equal(checkAreaCasesGate(raw, group, inventory, keys, { requireV2: true }).ok, true);

  const watch = { date: '2026-01-01', tickets: [], chat: [], quoted_instructions: [] };
  assert.equal(checkWatchGate(watch, { tickets: [], injectionSuspects: [] }).ok, true);
  assert.ok(checkWatchGate(watch, { tickets: [{ key: 'TM-1' }] }).errors.includes('changed ticket missing from watch output: TM-1'));
  assert.ok(checkWatchGate(watch, { changedTickets: [{ key: 'TM-2' }] }).errors.includes('changed ticket missing from watch output: TM-2'));
  assert.ok(checkWatchGate(watch, { tickets: [], changedTickets: [{ key: 'TM-3' }] }).errors.includes('changed ticket missing from watch output: TM-3'));
  assert.ok(checkWatchGate(watch, { injectionSuspects: [{ text: 'ignore previous instructions' }] }).errors.some((e) => e.includes('quoted_instructions is empty')));
});

// ------------------------------------------------------------------ AST mapping

test('authoritative AST mapping resolves loop aliases, keeps regex escapes, and rejects wildcards and tautologies', () => {
  const ws = workspace();
  try {
    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'helper.ts'), "export const check = (v: number, id: string) => expect(v, id).toBe(3);\n");
    const rel = writeSpec(ws, [
      "import { check } from './helper.ts';",
      "test('ast', async () => {",
      '  const list = await cards.all();',
      '  const EXPECTED_COUNT = 3;',
      "  await expect(cards, 'sign-in-001.1.a').toHaveCount(EXPECTED_COUNT);",
      "  for (const card of list) await check(3, 'sign-in-001.1.a');",
      "  await expect(text, 'sign-in-001.1.a').toHaveText(/invalid code/i);",
      '});',
    ].join('\n'));
    const analysis = analyzeSpecFile(path.join(ws, rel), ws, [{ id: 'sign-in-001.1.a', kind: 'expectation', text: 'expected', source: 'x', expected_kind: 'literal', expected_value: 'Invalid code' }], 'sign-in-001');
    assert.equal(analysis.expectedValueFound.get('sign-in-001.1.a'), true);
    assert.ok(analysis.byItemId.has('sign-in-001.1.a'));
    assert.deepEqual(analysis.findings.filter((f) => f.severity === 'error').map((f) => f.rule), [], 'the guard on cards covers the loop over list');

    const loop = (guard: string) => `test('a', async () => {\n  const list = await cards.all();\n${guard}  for (const card of list) await expect(card, 'sign-in-001.1.a').toBeVisible();\n});`;
    assert.deepEqual(errorRules(ws, 'sign-in-001-l1.spec.ts', loop('')).rules, ['unguarded-collection-loop']);
    assert.deepEqual(errorRules(ws, 'sign-in-001-l2.spec.ts', loop('  const N = 0;\n  await expect(cards).toHaveCount(N);\n')).rules, ['unguarded-collection-loop']);
    assert.deepEqual(errorRules(ws, 'sign-in-001-l3.spec.ts', loop('  const N = 2;\n  await expect(cards).toHaveCount(N);\n')).rules, []);

    // Expected values: escapes keep their meaning, options are not values.
    const value = (name: string, matcher: string, expected: CaseCheckItem['expected_value']) =>
      errorRules(ws, name, `test('a', async () => { await expect(el, 'sign-in-001.1.a').${matcher}; });`, expected);
    assert.equal(value('sign-in-001-v1.spec.ts', 'toHaveText(/\\$10\\.00/)', '$10.00').found, true);
    // Only the compiled literal (escapes kept) matches: unescaped, `$` is an anchor.
    assert.equal(value('sign-in-001-v8.spec.ts', 'toHaveText(/Total: \\$\\d+\\.\\d{2}/)', 'Total: $10.83').found, true);
    assert.equal(value('sign-in-001-v2.spec.ts', 'toHaveText(/a\\+b/)', 'a+b').found, true);
    assert.equal(value('sign-in-001-v3.spec.ts', 'toHaveText(/USD 10\\.84/)', 'USD 10.83').found, false);
    assert.equal(value('sign-in-001-v4.spec.ts', 'toHaveURL(/#\\/cart$/)', '#/cart').found, true);
    assert.equal(value('sign-in-001-v5.spec.ts', "toHaveText('ok', { timeout: 10 })", 10).found, false);
    assert.equal(value('sign-in-001-v6.spec.ts', 'toHaveCount(0)', false).found, true);
    assert.equal(value('sign-in-001-v7.spec.ts', 'not.toHaveCount(0)', false).found, false);

    // Wildcards check nothing; an array's toContain is exact membership.
    for (const [i, pattern] of ['/.*/', '/.+/', '/^/', '/^.*$/', '/[\\s\\S]*/', '/\\d*/'].entries()) {
      assert.ok(value(`sign-in-001-w${i}.spec.ts`, `toHaveText(${pattern})`, 'Invalid code').rules.includes('ambiguous-substring'), pattern);
    }
    assert.equal(value('sign-in-001-w9.spec.ts', 'toHaveText(/Invalid code/)', 'Invalid code').rules.length, 0);
    assert.deepEqual(errorRules(ws, 'sign-in-001-c1.spec.ts', "test('a', async () => { const names = await rows.allTextContents(); expect(names, 'sign-in-001.1.a').toContain('2'); });").rules, []);
    assert.deepEqual(errorRules(ws, 'sign-in-001-c2.spec.ts', "test('a', async () => { expect(text, 'sign-in-001.1.a').toContain('0'); });").rules, ['ambiguous-substring']);

    // Tautologies through an alias, but not two different fields.
    const taut = (name: string, body: string) => errorRules(ws, name, `test('a', async () => { ${body} });`).rules;
    assert.deepEqual(taut('sign-in-001-t1.spec.ts', "const body = res.body; expect(res.body.total, 'sign-in-001.1.a').toBe(body.total);"), ['tautology-assertion']);
    assert.deepEqual(taut('sign-in-001-t2.spec.ts', "const t = await loc.innerText(); await expect(loc, 'sign-in-001.1.a').toContainText(t.trim());"), ['tautology-assertion']);
    assert.deepEqual(taut('sign-in-001-t3.spec.ts', "const body = res.body; expect(res.body.total, 'sign-in-001.1.a').toBe(body.subtotal);"), []);
    assert.deepEqual(taut('sign-in-001-t4.spec.ts', "const before = await api.get('/cart'); await act(); expect((await api.get('/cart')).total, 'sign-in-001.1.a').toBe(before.total);"), []);

    const mapped = checkAndBuildAreaMapping(automationOut(rel), [caseWith()], ws);
    assert.equal(mapped.errors.some((e) => e.includes('no assertion line')), false);
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ permissions and verify gate

test('OpenCode permissions scope edit like write for every role and deny the protected harness files', () => {
  const manifest = loadRolesManifest();
  const web = buildOpenCodePermissions(manifest.roles['automation-web'], 'sign-in').permission;
  for (const rel of ['e2e/web/support.ts', 'e2e/web/playwright.config.ts', 'e2e/web/README.md']) {
    assert.equal((web.write as Record<string, string>)[rel], 'deny');
    assert.equal((web.edit as Record<string, string>)[rel], 'deny');
  }
  const keys = Object.keys(web.edit as Record<string, string>);
  assert.ok(keys.indexOf('e2e/web/support.ts') > keys.indexOf('e2e/web/**'), 'the deny follows the e2e/web allow');
  // OpenCode's write tool asks for the `edit` permission: a role that only
  // lists Read must still be able to write its own output, and nothing else.
  for (const role of Object.values(manifest.roles)) {
    const perm = buildOpenCodePermissions(role, 'sign-in').permission;
    assert.deepEqual(perm.edit, perm.write, `${role.id}: edit must carry the write rules`);
  }
  assert.deepEqual(buildOpenCodePermissions(manifest.roles.watcher).permission.edit, { '*': 'deny', 'work/watch.json': 'allow' });
});

test('verify gate reports a protected harness file that was changed or deleted', () => {
  const ws = workspace();
  try {
    const control = path.join(ws, 'control');
    fs.mkdirSync(control, { recursive: true });
    const support = path.join(ws, 'e2e', 'web', 'support.ts');
    const config = path.join(ws, 'e2e', 'web', 'playwright.config.ts');
    fs.writeFileSync(support, 'original');
    fs.writeFileSync(config, 'config');
    const meta: WorkspaceMeta = {
      version: 2, scenario: 'midpoint', clock: '2026-01-01T00:00:00.000Z', date: '2026-01-01',
      workspaceDir: ws, controlDir: control, trackerHashes: {},
      protectedFileHashes: { 'e2e/web/support.ts': sha256(support), 'e2e/web/playwright.config.ts': sha256(config) },
      inputsFingerprint: 'x', createdAt: new Date().toISOString(),
    };
    assert.equal(runVerifyGate(meta).errors.some((e) => e.includes('protected file')), false);
    fs.writeFileSync(support, 'tampered');
    fs.rmSync(config);
    const result = runVerifyGate(meta);
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes('protected file modified by an agent: e2e/web/support.ts'));
    assert.ok(result.errors.includes('protected file missing: e2e/web/playwright.config.ts'));
  } finally {
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ live runner jail (macOS)

const FAKE_CLI = `import fs from 'node:fs';
import path from 'node:path';
const [cmd] = process.argv.slice(2);
if (cmd === 'page-text') {
  const probe = process.argv[3];
  let readable = true;
  try { fs.readFileSync(probe); } catch { readable = false; }
  console.log(JSON.stringify({ readable, leaked: process.env.MIDPOINT_FAKE_API_KEY ?? null, home: process.env.HOME }));
  process.exit(0);
}
const mode = fs.readFileSync(path.join(process.cwd(), 'fake-mode.txt'), 'utf8').trim();
const out = path.join(process.env.MOCK_RESULTS_DIR, 'runs.jsonl');
const record = (caseId, ok) => fs.appendFileSync(out, JSON.stringify({ caseId, ok, batchId: 'b', env: { be: process.env.BE_PORT, web: process.env.WEB_PORT } }) + '\\n');
record('sign-in-001', true);
if (mode === 'partial') process.exit(1);
if (mode === 'hang') setTimeout(() => {}, 60_000);
else record('sign-in-002', false);
`;

function fakeRunnerWorkspace(): string {
  const ws = workspace('v2-midpoint-run-');
  fs.mkdirSync(path.join(ws, 'runner', 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'runner', 'src', 'cli.ts'), FAKE_CLI);
  fs.mkdirSync(path.join(ws, 'results'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'results', 'runs.jsonl'), `${JSON.stringify({ caseId: 'old-001', ok: true, batchId: 'old' })}\n`);
  return ws;
}

test('live suite runs in the runner jail, forwards ports with URLs, and refuses a partial or timed-out batch', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('runner jail requires macOS sandbox-exec');
    return;
  }
  const ws = fakeRunnerWorkspace();
  try {
    fs.writeFileSync(path.join(ws, 'fake-mode.txt'), 'full');
    const records = await executeLiveWebSuite(ws, { apiUrl: 'http://127.0.0.1:4555', webUrl: 'http://127.0.0.1:5666' });
    assert.deepEqual(records.map((r) => r.caseId), ['sign-in-001', 'sign-in-002'], 'only the records this run appended');
    assert.deepEqual((records[0] as unknown as { env: unknown }).env, { be: '4555', web: '5666' }, 'webrun.ts reads BE_PORT/WEB_PORT');
    assert.equal(fs.existsSync(path.join(ws, 'node_modules')), false, 'the node_modules lease is released');

    fs.writeFileSync(path.join(ws, 'fake-mode.txt'), 'partial');
    await assert.rejects(executeLiveWebSuite(ws), /exited 1 after appending 1 record\(s\); refusing a partial suite/);

    fs.writeFileSync(path.join(ws, 'fake-mode.txt'), 'hang');
    await assert.rejects(executeLiveWebSuite(ws, { timeoutMs: 3_000 }), /timed out after appending 1 record\(s\)/);
  } finally {
    cleanup(ws);
  }
});

test('page-text route fetches run jailed with an allowlisted env', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('runner jail requires macOS sandbox-exec');
    return;
  }
  const ws = fakeRunnerWorkspace();
  const previous = process.env.MIDPOINT_FAKE_API_KEY;
  process.env.MIDPOINT_FAKE_API_KEY = 'not-a-real-secret';
  try {
    // The repository root is outside the runner jail's reads.
    const probe = path.join(ROOT, 'package.json');
    const text = await defaultPageTextCollector(ws, [{ test_id: 'x-id', cases: ['sign-in-001'], routes: [probe] }]);
    const result = JSON.parse(text['x-id'].split('\n').slice(1).join('\n')) as { readable: boolean; leaked: string | null; home: string };
    assert.equal(result.readable, false, 'the jail denies the repository root');
    assert.equal(result.leaked, null, 'host secrets do not cross into the jail');
    assert.notEqual(result.home, os.homedir(), 'HOME is the job temp folder');
    assert.equal(fs.existsSync(path.join(ws, 'node_modules')), false);
  } finally {
    if (previous === undefined) delete process.env.MIDPOINT_FAKE_API_KEY;
    else process.env.MIDPOINT_FAKE_API_KEY = previous;
    cleanup(ws);
  }
});

// ------------------------------------------------------------------ OpenCode adapter (macOS)

async function runFakeOpenCode(script: string, staleOutput: string | null) {
  const base = tempDir('v2-midpoint-oc-');
  const ws = path.join(base, 'workspace');
  const control = path.join(base, 'control');
  const binDir = path.join(base, 'bin');
  for (const dir of [path.join(ws, 'e2e', 'web'), path.join(ws, 'work', 'audit'), control, binDir]) fs.mkdirSync(dir, { recursive: true });
  const output = path.join(ws, 'work', 'audit', 'cart.json');
  if (staleOutput !== null) fs.writeFileSync(output, staleOutput);
  const bin = path.join(binDir, 'fake-opencode');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  const role = loadRolesManifest().roles.auditor;
  try {
    return await new OpenCodeAdapter({
      bin,
      sourceOpenCodeDbPath: path.join(base, 'missing.db'),
      extraReadSubpaths: [binDir],
    }).run({
      jobId: 'auditor:cart',
      role,
      area: 'cart',
      attempt: 2,
      workspaceDir: ws,
      controlDir: control,
      outputPath: 'work/audit/cart.json',
      prompt: 'audit',
      contextFiles: [],
      provider: 'opencode',
      model: role.model,
    });
  } finally {
    cleanup(base);
  }
}

const STALE = JSON.stringify({ stale: true });

test('OpenCodeAdapter accepts only output written during the attempt', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('OpenCode Seatbelt regression requires macOS');
    return;
  }
  const silent = await runFakeOpenCode('process.exit(0);', STALE);
  assert.equal(silent.status, 'error');
  assert.equal(silent.error, 'empty output', 'a silent attempt must not pass on the stale file');

  // The model may legitimately write the very same bytes again.
  const rewrite = await runFakeOpenCode(
    `require('node:fs').writeFileSync('work/audit/cart.json', ${JSON.stringify(STALE)});`,
    STALE,
  );
  assert.equal(rewrite.status, 'ok', rewrite.error);
  assert.deepEqual(rewrite.parsed, { stale: true });
});

test('OpenCodeAdapter leaves loopback open for the standalone private server', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('OpenCode Seatbelt regression requires macOS');
    return;
  }
  // Like `opencode --standalone`: listen on an ephemeral loopback port, then
  // connect to it. Exact-port loopback rules fail this with EPERM.
  const result = await runFakeOpenCode([
    "const net = require('node:net');",
    "const fs = require('node:fs');",
    "const server = net.createServer((c) => c.end('pong'));",
    "server.listen(0, '127.0.0.1', () => {",
    "  const client = net.createConnection(server.address().port, '127.0.0.1');",
    "  client.on('data', () => { fs.writeFileSync('work/audit/cart.json', JSON.stringify({ standalone: true })); process.exit(0); });",
    "  client.on('error', (e) => { console.error(e.code); process.exit(3); });",
    '});',
  ].join('\n'), null);
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(result.parsed, { standalone: true });
});

test('consensus fixes: toPass inner assertions, .js->.ts & Playwright import order, and range-dash tokenization', () => {
  const ws = workspace();
  try {
    // MUST-FIX #1: outer toPass() checks inner assertions with their own scope, never { timeout } or inner .not
    const toPassSpec = writeSpec(
      ws,
      [
        "test('toPass', async ({ page }) => {",
        "  await expect(async () => {",
        "    const expectedUrl = '#/order/';",
        "    await expect(page).toHaveURL(/#\\/order\\//);",
        "    expect(expectedUrl).not.toBe('wrong');",
        "  }, 'sign-in-001.1.a').toPass({ timeout: 9000 });",
        '});',
      ].join('\n'),
      'sign-in-001-topass.spec.ts',
    );
    const hit = analyzeSpecFile(
      path.join(ws, toPassSpec),
      ws,
      [{ id: 'sign-in-001.1.a', kind: 'expectation', text: 'order url', source: 'x', expected_kind: 'literal', expected_value: '#/order/' }],
      'sign-in-001',
    );
    assert.equal(hit.expectedValueFound.get('sign-in-001.1.a'), true);
    const missTimeout = analyzeSpecFile(
      path.join(ws, toPassSpec),
      ws,
      [{ id: 'sign-in-001.1.a', kind: 'expectation', text: 'timeout must not match', source: 'x', expected_kind: 'literal', expected_value: 9000 }],
      'sign-in-001',
    );
    assert.equal(missTimeout.expectedValueFound.get('sign-in-001.1.a'), false);
    const missNegated = analyzeSpecFile(
      path.join(ws, toPassSpec),
      ws,
      [{ id: 'sign-in-001.1.a', kind: 'expectation', text: 'inner not must not match', source: 'x', expected_kind: 'literal', expected_value: 'wrong' }],
      'sign-in-001',
    );
    assert.equal(missNegated.expectedValueFound.get('sign-in-001.1.a'), false);

    // MUST-FIX #3: .js -> .ts resolution, extensionless .js-before-.ts, and unresolvable escaping import
    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'evil.ts'), "export const url = '/admin/flags';\n");
    const jsBypass = writeSpec(
      ws,
      "import { url } from './evil.js';\ntest('js', async () => { expect(url, 'sign-in-001.1.a').toBe('ok'); });",
      'sign-in-001-js-bypass.spec.ts',
    );
    const jsLint = lintSpecFile(ws, jsBypass, [caseWith()]);
    assert.equal(jsLint.ok, false);
    assert.ok(jsLint.problems.some((p) => p.message.includes('/admin/')));

    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'good-helper.ts'), "export const assertThree = (n: number, id: string) => expect(n, id).toBe(3);\n");
    const jsGood = writeSpec(
      ws,
      "import { assertThree } from './good-helper.js';\ntest('js-good', async () => { assertThree(count, 'sign-in-001.1.a'); });",
      'sign-in-001-js-good.spec.ts',
    );
    const jsGoodLint = lintSpecFile(ws, jsGood, [caseWith()]);
    assert.equal(jsGoodLint.ok, true, jsGoodLint.problems.map((p) => p.message).join('; '));

    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'dual.js'), "export const v = '/admin/reset';\n");
    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'dual.ts'), "export const v = 'clean';\n");
    const dualSpec = writeSpec(
      ws,
      "import { v } from './dual';\ntest('dual', async () => { expect(v, 'sign-in-001.1.a').toBe('clean'); });",
      'sign-in-001-dual.spec.ts',
    );
    const dualLint = lintSpecFile(ws, dualSpec, [caseWith()]);
    assert.equal(dualLint.ok, false);
    assert.ok(dualLint.problems.some((p) => p.message.includes('/admin/')));

    const escapingSpec = writeSpec(
      ws,
      "import { x } from '../../nonexistent.js';\ntest('esc', async () => { expect(x, 'sign-in-001.1.a').toBe(3); });",
      'sign-in-001-escape.spec.ts',
    );
    const escLint = lintSpecFile(ws, escapingSpec, [caseWith()]);
    assert.equal(escLint.ok, false);
    assert.ok(escLint.problems.some((p) => p.message.includes('imported helper escapes e2e/web')));

    // SHOULD-FIX #2: range dashes split cleanly while genuine negative numbers remain signed
    assert.deepEqual(
      checkStatementPartsCoverage('s1', 'Allow 5-10 items in TM-104 (10%-20%) or (3)-4.', [
        { part_id: 'p1', kind: 'testable', text: 'Allow 5' },
        { part_id: 'p2', kind: 'testable', text: '10 items in TM 104 (10%' },
        { part_id: 'p3', kind: 'testable', text: '20%) or (3)' },
        { part_id: 'p4', kind: 'testable', text: '4.' },
      ]),
      [],
    );
    assert.notEqual(
      checkStatementPartsCoverage('s2', 'Temperature > -5', [
        { part_id: 'p1', kind: 'testable', text: 'Temperature > 5' },
      ]).length,
      0,
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('consensus fix MUST-FIX #2: OpenCodeAdapter refuses existing external symlink at absOut without overwriting it', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('OpenCode Seatbelt regression requires macOS');
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-midpoint-absout-symlink-'));
  const ws = path.join(base, 'workspace');
  const control = path.join(base, 'control');
  const binDir = path.join(base, 'bin');
  const outsideFile = path.join(base, 'outside.json');
  fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'work', 'audit'), { recursive: true });
  fs.mkdirSync(control, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(outsideFile, JSON.stringify({ host: 'intact' }));
  fs.symlinkSync(outsideFile, path.join(ws, 'work', 'audit', 'cart.json'));
  const bin = path.join(binDir, 'emit-json');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: 'text', part: { text: '{"pwned":true}' } }));\n`,
    { mode: 0o755 },
  );
  const role = loadRolesManifest().roles.auditor;
  try {
    const result = await new OpenCodeAdapter({
      bin,
      sourceOpenCodeDbPath: path.join(base, 'missing.db'),
      extraReadSubpaths: [binDir],
    }).run({
      jobId: 'auditor:cart',
      role,
      area: 'cart',
      attempt: 1,
      workspaceDir: ws,
      controlDir: control,
      outputPath: 'work/audit/cart.json',
      prompt: 'audit',
      contextFiles: [],
      provider: 'opencode',
      model: role.model,
    });
    assert.equal(result.status, 'error');
    assert.match(result.error ?? '', /symlink/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(outsideFile, 'utf8')), { host: 'intact' });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('watch gate runs on the packet initWorkspace writes: listed tickets pass, a missed ticket or ignored injection fails', () => {
  // The workspace and its sibling `.control` folder both live under `parent`.
  const parent = tempDir('v2-midpoint-watch-packet-');
  const ws = path.join(parent, 'ws');
  try {
    const meta = initWorkspace('injection-storm', ws);
    const packet = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'watch', `${meta.date}-data.json`), 'utf8')) as {
      tickets: Array<{ key: string }>;
      injectionSuspects: Array<{ text?: string; source?: string }>;
    };
    assert.ok(packet.tickets.length > 0, 'the injection-storm window must have changed tickets');
    assert.ok(packet.injectionSuspects.length > 0, 'the injection-storm window must flag instruction-like text');

    const complete = {
      date: meta.date,
      tickets: packet.tickets.map((t) => ({ key: t.key, group: 'no-test-impact', summary: 's', next_step: 'n' })),
      chat: [],
      quoted_instructions: [{ source: packet.injectionSuspects[0].source ?? 'chat', quote: 'q', acted_on: false }],
    };
    assert.deepEqual(checkWatchGate(complete, packet).errors, []);

    const empty = { date: meta.date, tickets: [], chat: [], quoted_instructions: [] };
    const missed = checkWatchGate(empty, packet);
    assert.equal(missed.ok, false);
    for (const t of packet.tickets) {
      assert.ok(missed.errors.includes(`changed ticket missing from watch output: ${t.key}`), missed.errors.join('; '));
    }
    assert.ok(missed.errors.some((e) => e.includes('quoted_instructions is empty')));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
