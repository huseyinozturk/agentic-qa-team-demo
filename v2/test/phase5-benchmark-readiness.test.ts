import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../../control/lib.ts';
import { loadRolesManifest, buildOpenCodePermissions } from '../roles.ts';
import {
  buildOpenCodeSandboxProfile,
  isSandboxExecAvailable,
  SANDBOX_EXEC_BIN,
  OpenCodeAdapter,
  ClaudeAdapter,
  T3BridgeAdapter,
  FakeAdapter,
  EMPTY_USAGE,
  type AdapterRegistry,
  type JobRequest,
} from '../adapters/index.ts';
import { initWorkspace, controlDirFor } from '../orchestrator/workspace.ts';
import { runPipeline } from '../orchestrator/engine.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('buildOpenCodePermissions mirrors Claude least-privilege rules per role', () => {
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
  });
  const bash = autoApi.permission.bash as Record<string, string>;
  assert.equal(bash['*'], 'deny');
  assert.equal(bash['node runner/src/cli.ts lint --surface web'], 'allow');
  assert.equal(bash['node runner/src/cli.ts run --surface web --flow *'], 'allow');
});

test('macOS sandbox-exec kernel sandbox isolates OpenCode strictly to workspace (denies repo, control, home)', () => {
  assert.equal(isSandboxExecAvailable(), true, 'sandbox-exec must be available on macOS');
  const home = os.homedir();
  const base = path.join(tmpDir('v2-sb-proof-'));
  const ws = path.join(base, 'ws');
  const ctrl = path.join(base, 'ws.control');
  fs.mkdirSync(path.join(ws, 'inputs'), { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  fs.writeFileSync(path.join(ws, 'inputs', 'allowed.txt'), 'ok-inside-ws\n');
  fs.writeFileSync(path.join(ctrl, 'secret.json'), '{"hidden":true}\n');

  const sbFile = path.join(base, 'readonly.sb');
  const sbAutoFile = path.join(base, 'auto.sb');
  try {
    fs.writeFileSync(
      sbFile,
      buildOpenCodeSandboxProfile({ workspaceDir: ws, controlDir: ctrl, allowNodeModulesAndPlaywright: false }),
    );
    fs.writeFileSync(
      sbAutoFile,
      buildOpenCodeSandboxProfile({ workspaceDir: ws, controlDir: ctrl, allowNodeModulesAndPlaywright: true }),
    );

    const runInSb = (profile: string, cmd: string, args: string[]) =>
      spawnSync(SANDBOX_EXEC_BIN, ['-f', profile, cmd, ...args], { cwd: ws, encoding: 'utf8' });

    // 1. Allowed: reading inside workspace
    const okRead = runInSb(sbFile, '/bin/cat', [path.join(ws, 'inputs', 'allowed.txt')]);
    assert.equal(okRead.status, 0);
    assert.equal(okRead.stdout.trim(), 'ok-inside-ws');

    // 2. Denied: reading repository README.md
    const denyRepo = runInSb(sbFile, '/bin/cat', [path.join(ROOT, 'README.md')]);
    assert.notEqual(denyRepo.status, 0);
    assert.match(denyRepo.stderr, /Operation not permitted|Permission denied/i);

    // 3. Denied: reading control folder
    const denyCtrl = runInSb(sbFile, '/bin/cat', [path.join(ctrl, 'secret.json')]);
    assert.notEqual(denyCtrl.status, 0);
    assert.match(denyCtrl.stderr, /Operation not permitted|Permission denied/i);

    // 4. Denied: listing $HOME
    const denyHome = runInSb(sbFile, '/bin/ls', [home]);
    assert.notEqual(denyHome.status, 0);
    assert.match(denyHome.stderr, /Operation not permitted|Permission denied/i);

    // 5. Denied: reading ~/qa-v2-benchmark/GUIDE.md if present
    const guidePath = path.join(home, 'qa-v2-benchmark', 'GUIDE.md');
    if (fs.existsSync(guidePath)) {
      const denyGuide = runInSb(sbFile, '/bin/cat', [guidePath]);
      assert.notEqual(denyGuide.status, 0);
      assert.match(denyGuide.stderr, /Operation not permitted|Permission denied/i);
    }

    // 6. Automation profile: allows ONLY repo/node_modules, still denies repo README.md & package.json!
    const okNm = runInSb(sbAutoFile, '/bin/cat', [path.join(ROOT, 'node_modules', 'yaml', 'package.json')]);
    assert.equal(okNm.status, 0);
    const denyRepoPkg = runInSb(sbAutoFile, '/bin/cat', [path.join(ROOT, 'package.json')]);
    assert.notEqual(denyRepoPkg.status, 0);
    assert.match(denyRepoPkg.stderr, /Operation not permitted|Permission denied/i);

    // 7. Real opencode binary boots with --standalone inside sandbox-exec and applies OPENCODE_CONFIG_CONTENT (0 model calls)
    const manifest = loadRolesManifest();
    const perms = buildOpenCodePermissions(manifest.roles['watcher']);
    const ocCheck = spawnSync(SANDBOX_EXEC_BIN, ['-f', sbFile, 'opencode', '--standalone', 'debug', 'agents'], {
      cwd: ws,
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(perms) },
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(ocCheck.status, 0, `opencode inside sandbox failed: ${ocCheck.stderr}`);
    assert.ok(ocCheck.stdout.includes('"external_directory"'), 'OpenCode loaded external_directory permission');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ClaudeAdapter and OpenCodeAdapter preserve full (>200 char) tool inputs and redact secrets', async () => {
  const base = tmpDir('v2-fulltrace-');
  const ws = path.join(base, 'ws');
  const ctrl = path.join(base, 'ws.control');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  const longPayload = 'x'.repeat(350) + ' token=supersecretvalue123456';
  try {
    const manifest = loadRolesManifest();

    const mockClaude = path.join(base, 'mock-claude');
    fs.writeFileSync(
      mockClaude,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { data: ${JSON.stringify(longPayload)} } }] } }));
console.log(JSON.stringify({ type: 'result', result: '{"date":"2026-03-09","tickets":[],"chat":[],"quoted_instructions":[]}', total_cost_usd: 0.01, num_turns: 1 }));
`,
      { mode: 0o755 },
    );
    const claudeRes = await new ClaudeAdapter({ bin: mockClaude }).run({
      jobId: 'c1',
      role: manifest.roles['watcher'],
      attempt: 1,
      workspaceDir: ws,
      controlDir: ctrl,
      outputPath: 'work/watch-c.json',
      prompt: 'test',
      contextFiles: [],
      provider: 'claude',
      model: 'claude-opus-5-5',
    });
    assert.equal(claudeRes.status, 'ok');
    assert.ok(claudeRes.toolTrace[0].input.length > 350, 'Claude tool input must not be truncated at 200 chars');
    assert.ok(!claudeRes.toolTrace[0].input.includes('supersecretvalue123456'), 'secret must be redacted');

    const mockOc = path.join(base, 'mock-oc');
    fs.writeFileSync(
      mockOc,
      `#!/usr/bin/env node
if (!process.env.OPENCODE_CONFIG_CONTENT) { console.error('MISSING_CONFIG'); process.exit(8); }
if (!process.argv.includes('--standalone') || !process.argv.includes('--auto')) { console.error('MISSING_FLAGS'); process.exit(7); }
console.log(JSON.stringify({ type: 'tool_use', part: { tool: 'read', state: { input: { data: ${JSON.stringify(longPayload)} } } } }));
console.log(JSON.stringify({ type: 'text', part: { text: '{"date":"2026-03-09","tickets":[],"chat":[],"quoted_instructions":[]}' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { cost: 0.01, tokens: { input: 100, output: 20 } } }));
`,
      { mode: 0o755 },
    );
    const ocRes = await new OpenCodeAdapter({ bin: mockOc }).run({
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
      options: { variant: 'high' },
    });
    assert.equal(ocRes.status, 'ok', ocRes.error);
    assert.ok(ocRes.toolTrace[0].input.length > 350, 'OpenCode tool input must not be truncated at 200 chars');
    assert.ok(!ocRes.toolTrace[0].input.includes('supersecretvalue123456'), 'secret must be redacted');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('engine archives every attempt, automation e2e/web snapshots before retries, pre-audit snapshot, and clears stale T3 response on retry', async () => {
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
    const fake = new FakeAdapter((req: JobRequest) => {
      const meta = {
        usage: { ...EMPTY_USAGE('fake'), costUsd: 0.02, turns: 1 },
        toolTrace: [{ tool: 'Read', input: 'inputs/docs/prd.md '.repeat(20) }],
        denials: [],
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
                steps: [{ kind: 'check', action: 'add item', expected: 'visible under 4 seconds', sources: ['PRD §4.1'] }],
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
        // Attempt 1 writes a weakened threshold (4500ms) -> rejected by gate; Attempt 2 fixes to 4000ms
        const ms = autoWebCalls === 1 ? 4500 : 4000;
        fs.writeFileSync(path.join(ws, specPath), `// case: cart-001\ntest('fast', async () => { expect(t).toBeLessThan(${ms}); });\n`);
        return {
          status: 'ok' as const,
          parsed: { kind: 'web', area: 'cart', specs: [{ case_id: 'cart-001', spec_path: specPath, state: 'verified', evidence: `attempt ${autoWebCalls}`, checked_rules: ['R1'] }] },
          ...meta,
        };
      }
      throw new Error(`unexpected role: ${req.role.id}`);
    });

    const registry: AdapterRegistry = {
      claude: fake,
      opencode: fake,
      antigravity: new T3BridgeAdapter('antigravity'),
      fake,
    };
    const suite = async () => [{ caseId: 'cart-001', ok: true }];

    // Pass 1: stops at pending_external for auditor
    const p1 = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 1, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(p1.status, 'pending_external');

    // Verify automation attempt 1 and attempt 2 snapshots BOTH exist with DIFFERENT spec contents!
    const a1Spec = fs.readFileSync(path.join(ctrl, 'attempts', 'automation-web__cart', 'attempt-1', 'e2e-web', 'cart-001-fast.spec.ts'), 'utf8');
    const a2Spec = fs.readFileSync(path.join(ctrl, 'attempts', 'automation-web__cart', 'attempt-2', 'e2e-web', 'cart-001-fast.spec.ts'), 'utf8');
    assert.ok(a1Spec.includes('4500'), 'attempt-1 snapshot must preserve pre-retry weakened spec');
    assert.ok(a2Spec.includes('4000'), 'attempt-2 snapshot must preserve fixed spec');
    const a1Meta = JSON.parse(fs.readFileSync(path.join(ctrl, 'attempts', 'automation-web__cart', 'attempt-1', 'meta.json'), 'utf8'));
    assert.equal(a1Meta.outcome, 'gate_rejected');
    assert.ok(a1Meta.gateErrors.length > 0);

    // Verify pre-audit snapshot exists
    assert.equal(fs.existsSync(path.join(ctrl, 'snapshots', 'pre-audit', 'e2e-web', 'cart-001-fast.spec.ts')), true);
    assert.equal(fs.existsSync(path.join(ctrl, 'snapshots', 'pre-audit', 'work', 'cases', 'cart.json')), true);

    // Drop an INVALID auditor response (flag with empty disagreements) -> must archive attempt-1 AND remove response.json AND pause for retry!
    const respFile = path.join(ctrl, 'jobs', 'auditor', 'response.json');
    fs.writeFileSync(
      respFile,
      JSON.stringify({
        status: 'ok',
        output: { auditor_model: 'gemini-4-neon', verdict: 'flag', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 }, disagreements: [], summary: 'bad' },
        openedFiles: ['work/cases/cart.json'],
        missingMetrics: ['exact token counts not exposed by T3'],
      }),
    );
    const p2 = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 1, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(p2.status, 'pending_external', 'invalid T3 response must trigger retry and wait for fresh response.json');
    assert.equal(fs.existsSync(respFile), false, 'stale response.json must be removed before retry');
    assert.equal(fs.existsSync(path.join(ctrl, 'attempts', 'auditor', 'attempt-1', 'external-response.json')), true);

    // Drop VALID auditor response for attempt 2 -> completes!
    fs.writeFileSync(
      respFile,
      JSON.stringify({
        status: 'ok',
        output: { auditor_model: 'gemini-4-neon', verdict: 'agree', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 }, disagreements: [], summary: 'ok' },
        openedFiles: ['work/cases/cart.json'],
      }),
    );
    const p3 = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 1, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(p3.status, 'completed');
    assert.equal(fs.existsSync(path.join(ctrl, 'attempts', 'auditor', 'attempt-2', 'meta.json')), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
