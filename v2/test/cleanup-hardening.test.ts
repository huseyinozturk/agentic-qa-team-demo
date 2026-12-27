// Backlog hardening: the broker reads workspace files as strict regular files
// (a planted symlink is ignored, never followed), and spec_run runs the
// workspace's runner copy (which no role and no jail can write) into a private
// results folder, never the workspace's cumulative results log.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { isSandboxExecAvailable } from '../adapters/index.ts';
import { createBrokerServer } from '../broker/server.ts';
import { runnerJailSpec } from '../broker/tools.ts';
import { loadRolesManifest, resolveShardWriteScope } from '../roles.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tempOuter(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-hardening-')));
}

function workspaceAt(outer: string): string {
  const ws = path.join(outer, 'ws');
  for (const rel of ['e2e/web', 'work/cases', 'results']) fs.mkdirSync(path.join(ws, rel), { recursive: true });
  return ws;
}

const CASE = {
  area: 'cart',
  rules: [{ rule_id: 'R1', source: 'S', condition: 'c', expected: 'e' }],
  cases: [
    {
      id: 'cart-001',
      title: 'Cart',
      type: 'regression',
      suite: 'regression',
      group: 'cart',
      tickets: [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'ui',
      steps: [
        { kind: 'check', action: 'open cart', expected: 'cart opens', sources: ['S'], items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'cart', source: 'S' }] },
      ],
    },
  ],
  clarifications: [],
};

function writeCase(ws: string, value: unknown = CASE): void {
  fs.writeFileSync(path.join(ws, 'work', 'cases', 'cart.json'), JSON.stringify(value, null, 2) + '\n');
}

function writeSpec(ws: string, ids: string[], tags = 'regression'): string {
  const file = path.join(ws, 'e2e', 'web', 'cart-001.spec.ts');
  fs.writeFileSync(
    file,
    [
      '// case: cart-001',
      '// tickets: [none]',
      '// name: cart',
      `// tags: [${tags}]`,
      "import { test, expect } from '@playwright/test';",
      "test('cart-001', async ({ page }) => {",
      ...ids.map((id) => `  await expect(page.getByTestId('${id}'), 'cart-001.1.a').toBeVisible();`),
      '});',
      '',
    ].join('\n'),
  );
  return file;
}

async function withBroker(
  job: { area?: string; allowedTools: string[]; workspaceDir: string; apiUrl?: string; resultsDir?: string },
  fn: (call: (name: string, args: unknown) => Promise<any>) => Promise<void>,
): Promise<void> {
  const broker = createBrokerServer(job.apiUrl ? { apiUrl: job.apiUrl } : {});
  const token = broker.registerJobToken({
    jobId: 'cleanup-hardening',
    role: 'automation-web',
    allowedTools: job.allowedTools,
    workspaceDir: job.workspaceDir,
    ...(job.area ? { area: job.area } : {}),
    ...(job.apiUrl ? { apiUrl: job.apiUrl } : {}),
    ...(job.resultsDir ? { resultsDir: job.resultsDir } : {}),
  });
  const { port } = await broker.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(async (name, args) => {
      const response = await fetch(base, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return response.json();
    });
  } finally {
    await broker.close();
  }
}

const lintResult = (response: any) => response.result.structuredContent.results[0];

test('broker ignores symlinked app facts, symlinked web source files and symlinked source folders', async () => {
  const outer = tempOuter();
  const ws = workspaceAt(outer);
  try {
    writeCase(ws);
    // Outside files carry a host marker and ids that must never become facts.
    const outsideFacts = path.join(outer, 'host-facts.json');
    fs.writeFileSync(outsideFacts, JSON.stringify({ static: ['host-fact-id'], dynamic: [], marker: 'HOST-FACTS-MARKER' }));
    fs.mkdirSync(path.join(ws, 'app-facts'), { recursive: true });
    fs.symlinkSync(outsideFacts, path.join(ws, 'app-facts', 'testids.json'));

    fs.mkdirSync(path.join(ws, 'web', 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'web', 'src', 'app.tsx'), '<div data-testid="real-src-id" />\n');
    const outsideSource = path.join(outer, 'host-source.tsx');
    fs.writeFileSync(outsideSource, '<div data-testid="host-src-id">HOST-SOURCE-MARKER</div>\n');
    fs.symlinkSync(outsideSource, path.join(ws, 'web', 'src', 'leak.tsx'));
    const outsideDir = path.join(outer, 'host-src-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'nested.tsx'), '<div data-testid="host-dir-id">HOST-DIR-MARKER</div>\n');
    fs.symlinkSync(outsideDir, path.join(ws, 'web', 'src', 'linked'));

    writeSpec(ws, ['real-src-id', 'host-fact-id', 'host-src-id', 'host-dir-id']);
    await withBroker({ area: 'cart', allowedTools: ['spec_lint'], workspaceDir: ws }, async (call) => {
      const response = await call('spec_lint', { files: ['e2e/web/cart-001.spec.ts'] });
      const result = lintResult(response);
      const testidMessages = result.problems.filter((p: any) => p.rule === 'testid').map((p: any) => p.message);
      assert.equal(testidMessages.some((m: string) => m.includes('real-src-id')), false, 'a real source id is a fact');
      for (const id of ['host-fact-id', 'host-src-id', 'host-dir-id']) {
        assert.equal(testidMessages.some((m: string) => m.includes(id)), true, `${id} must not be accepted from outside the workspace`);
      }
      assert.doesNotMatch(JSON.stringify(response), /HOST-FACTS-MARKER|HOST-SOURCE-MARKER|HOST-DIR-MARKER/);
    });
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test('spec lint ignores symlinked e2e config, smoke allowlist and testability files', async () => {
  const outer = tempOuter();
  const ws = workspaceAt(outer);
  try {
    fs.mkdirSync(path.join(ws, 'app-facts'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'app-facts', 'testids.json'), JSON.stringify({ static: ['known-id'], dynamic: [] }));
    const caseWithFlow = JSON.parse(JSON.stringify(CASE));
    caseWithFlow.cases[0].steps = [
      { kind: 'check', action: 'open cart', expected: 'cart opens', sources: ['S'], items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'cart', source: 'S' }] },
      {
        kind: 'check',
        action: 'open checkout',
        expected: 'checkout opens',
        sources: ['S'],
        ui_testids: ['flow-id'],
        items: [{ id: 'cart-001.2.a', kind: 'expectation', text: 'checkout', source: 'S' }],
      },
    ];
    writeCase(ws, caseWithFlow);
    writeSpec(ws, ['flow-id'], 'smoke');

    const outsideConfig = path.join(outer, 'host-e2e-config.json');
    fs.writeFileSync(outsideConfig, JSON.stringify({ allowedTags: [], marker: 'HOST-CONFIG-MARKER' }));
    fs.symlinkSync(outsideConfig, path.join(ws, 'e2e', 'e2e.config.json'));
    const outsideAllow = path.join(outer, 'host-allowlist.json');
    fs.writeFileSync(outsideAllow, JSON.stringify({ smoke: [], critical: [], marker: 'HOST-ALLOW-MARKER' }));
    fs.symlinkSync(outsideAllow, path.join(ws, 'e2e', 'smoke-allowlist.json'));
    const outsideTestability = path.join(outer, 'host-testability.json');
    fs.writeFileSync(
      outsideTestability,
      JSON.stringify({
        decisions: [{ verdict: 'needs-flow-verification', test_id: 'flow-id', blocks_cases: ['cart-001'] }],
        marker: 'HOST-TESTABILITY-MARKER',
      }),
    );
    fs.symlinkSync(outsideTestability, path.join(ws, 'work', 'testability.json'));

    await withBroker({ area: 'cart', allowedTools: ['spec_lint'], workspaceDir: ws }, async (call) => {
      const response = await call('spec_lint', { files: ['e2e/web/cart-001.spec.ts'] });
      const result = lintResult(response);
      // The outside config would reject "regression" tags; ignoring it leaves no tag rule.
      assert.equal(result.problems.some((p: any) => p.rule === 'tag'), false, 'a symlinked e2e.config.json must be ignored');
      // The outside allowlist would reject the smoke tag; ignoring it leaves no allowlist rule.
      assert.equal(result.problems.some((p: any) => p.rule === 'tag-allowlist'), false, 'a symlinked smoke allowlist must be ignored');
      // The outside testability file would exempt flow-id; ignoring it reports the id.
      assert.equal(result.problems.some((p: any) => p.rule === 'testid' && p.message.includes('flow-id')), true, 'a symlinked testability file must be ignored');
      assert.doesNotMatch(JSON.stringify(response), /HOST-CONFIG-MARKER|HOST-ALLOW-MARKER|HOST-TESTABILITY-MARKER/);
    });
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test('broker ignores symlinked case files and a symlinked work/cases folder', async () => {
  const outer = tempOuter();
  const ws = workspaceAt(outer);
  try {
    writeSpec(ws, ['cart-total']);
    const outsideFile = path.join(outer, 'host-cart.json');
    fs.writeFileSync(outsideFile, JSON.stringify({ ...CASE, marker: 'HOST-CASE-MARKER' }));
    fs.symlinkSync(outsideFile, path.join(ws, 'work', 'cases', 'cart.json'));
    await withBroker({ area: 'cart', allowedTools: ['spec_list', 'spec_lint'], workspaceDir: ws }, async (call) => {
      const lint = await call('spec_lint', { files: ['e2e/web/cart-001.spec.ts'] });
      assert.equal(lintResult(lint).problems.some((p: any) => p.rule === 'area-scope'), true, 'a symlinked case file must not define the area');
      const listed = await call('spec_list', {});
      assert.deepEqual(listed.result.structuredContent.specs, [], 'no case file means no area spec');
      assert.doesNotMatch(JSON.stringify([lint, listed]), /HOST-CASE-MARKER/);
    });

    // A whole symlinked cases folder is refused too.
    fs.rmSync(path.join(ws, 'work', 'cases'), { recursive: true, force: true });
    const outsideDir = path.join(outer, 'host-cases');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'cart.json'), JSON.stringify({ ...CASE, marker: 'HOST-CASES-DIR-MARKER' }));
    fs.symlinkSync(outsideDir, path.join(ws, 'work', 'cases'));
    await withBroker({ area: 'cart', allowedTools: ['spec_list', 'spec_lint'], workspaceDir: ws }, async (call) => {
      const lint = await call('spec_lint', { files: ['e2e/web/cart-001.spec.ts'] });
      assert.equal(lintResult(lint).problems.some((p: any) => p.rule === 'area-scope'), true, 'a symlinked cases folder must not define the area');
      const listed = await call('spec_list', {});
      assert.deepEqual(listed.result.structuredContent.specs, []);
      assert.doesNotMatch(JSON.stringify([lint, listed]), /HOST-CASES-DIR-MARKER/);
    });
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test('spec lint refuses a spec reached through a symlinked e2e/web folder', async () => {
  const outer = tempOuter();
  const ws = workspaceAt(outer);
  try {
    writeCase(ws);
    // The whole e2e/web folder is a link to a host folder holding a spec with
    // the right header: realpath containment alone would accept it.
    fs.rmSync(path.join(ws, 'e2e', 'web'), { recursive: true, force: true });
    const hostWeb = path.join(outer, 'host-web');
    fs.mkdirSync(hostWeb, { recursive: true });
    fs.writeFileSync(
      path.join(hostWeb, 'cart-001.spec.ts'),
      "// case: cart-001\n// tickets: [none]\n// name: HOST-SPEC-MARKER\n// tags: [regression]\nimport { test } from '@playwright/test';\ntest('x', async () => {});\n",
    );
    fs.symlinkSync(hostWeb, path.join(ws, 'e2e', 'web'));
    await withBroker({ area: 'cart', allowedTools: ['spec_lint'], workspaceDir: ws }, async (call) => {
      const response = await call('spec_lint', { files: ['e2e/web/cart-001.spec.ts'] });
      const result = lintResult(response);
      assert.equal(result.ok, false);
      assert.deepEqual(result.problems.map((p: any) => p.rule), ['file-exists']);
      assert.doesNotMatch(JSON.stringify(response), /HOST-SPEC-MARKER/);
    });
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test('no role and no runner jail can write the workspace runner copy that spec_run executes', () => {
  const outer = tempOuter();
  const ws = workspaceAt(outer);
  try {
    const runnerDir = path.join(ws, 'runner');
    // A write grant covers the runner copy when it is that folder, inside it,
    // or one of its ancestors (the workspace itself).
    const covers = (grant: string): boolean =>
      grant === runnerDir || grant.startsWith(`${runnerDir}${path.sep}`) || runnerDir.startsWith(`${grant}${path.sep}`);
    for (const role of Object.values(loadRolesManifest().roles)) {
      for (const area of ['cart', 'triage', undefined]) {
        const scope = resolveShardWriteScope(ws, role, { area, date: '2026-12-09' });
        for (const grant of [...scope.writeSubpaths, ...scope.writeLiterals]) {
          assert.equal(covers(grant), false, `${role.id} (${area ?? 'no area'}) may write ${grant}`);
        }
      }
    }
    const jail = runnerJailSpec(ws, path.join(outer, 'job-tmp'), {}, { extraWrite: [path.join(outer, 'private-results')] });
    for (const grant of jail.writeSubpaths ?? []) assert.equal(covers(grant), false, `the runner jail may write ${grant}`);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

// The files initWorkspace copies for the runner: its source and the
// owner's Playwright harness.
function copyRunnerHarness(ws: string): void {
  const copy = (rel: string): void => {
    const dest = path.join(ws, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dest);
  };
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  for (const file of walk(path.join(ROOT, 'runner', 'src'))) copy(path.relative(ROOT, file));
  for (const rel of ['e2e/web/playwright.config.ts', 'e2e/web/support.ts']) copy(rel);
}

function writeRunnableSpec(ws: string, id: string, body: string): void {
  fs.writeFileSync(
    path.join(ws, 'e2e', 'web', `${id}.spec.ts`),
    [
      `// case: ${id}`,
      '// tickets: [none]',
      `// name: ${id}`,
      '// tags: [regression]',
      "import { test, expect } from '@playwright/test';",
      // no page fixture: Playwright runs it without launching a browser
      `test('${id}', async () => { ${body} });`,
      '',
    ].join('\n'),
  );
}

test('spec_run runs real specs to the right verdict on the agent path and the private-results path', async (t) => {
  if (!isSandboxExecAvailable()) {
    t.skip('requires macOS Seatbelt');
    return;
  }
  const outer = tempOuter();
  const ws = workspaceAt(outer);
  // The runner resets the backend before each spec: a loopback stand-in answers.
  const backend = http.createServer((req, res) => {
    res.writeHead(req.url === '/admin/config' ? 404 : 200, { 'content-type': 'application/json' });
    res.end(req.url === '/flags' ? '{"flags":{}}' : '{}');
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', () => resolve()));
  const apiUrl = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
  const privateResults = path.join(outer, 'private-results');
  fs.mkdirSync(privateResults, { recursive: true });
  try {
    copyRunnerHarness(ws);
    const twoCases = JSON.parse(JSON.stringify(CASE));
    twoCases.cases.push({ ...twoCases.cases[0], id: 'cart-002', steps: [{ ...twoCases.cases[0].steps[0], items: [{ id: 'cart-002.1.a', kind: 'expectation', text: 'cart', source: 'S' }] }] });
    writeCase(ws, twoCases);
    writeRunnableSpec(ws, 'cart-001', 'expect(1).toBe(1);');
    writeRunnableSpec(ws, 'cart-002', "expect(1, 'cart-002.1.a').toBe(2);");
    // A record left in the workspace's cumulative log changes nothing, and the
    // agent's own runs never add to it.
    const runsFile = path.join(ws, 'results', 'runs.jsonl');
    const seeded = JSON.stringify({ caseId: 'cart-002', ok: true, marker: 'HOST-RUNS-MARKER' }) + '\n';
    fs.writeFileSync(runsFile, seeded);

    for (const resultsDir of [undefined, privateResults]) {
      const label = resultsDir ? 'private-results path' : 'agent path';
      await withBroker({ area: 'cart', allowedTools: ['spec_run'], workspaceDir: ws, apiUrl, resultsDir }, async (call) => {
        const passed = (await call('spec_run', { flows: ['cart-001'] })).result.structuredContent.results[0];
        assert.equal(passed.status, 'passed', `${label}: a passing spec passes (${passed.error_excerpt})`);
        assert.equal(passed.failed_item_id, null);
        const failedResponse = await call('spec_run', { flows: ['cart-002'] });
        const failed = failedResponse.result.structuredContent.results[0];
        assert.equal(failed.status, 'failed', `${label}: a failing spec fails`);
        assert.equal(failed.failed_item_id, 'cart-002.1.a', `${label}: the failing check item is named`);
        assert.ok(failed.evidence_refs.some((ref: string) => ref.endsWith('/playwright.log')), `${label}: the run log is evidence`);
        assert.doesNotMatch(JSON.stringify(failedResponse), /HOST-RUNS-MARKER/);
        assert.equal('aria_excerpt' in failed, false, `${label}: a case without a page has no page excerpt`);
      });
    }
    // The bench runner's evidence gives the same excerpt as a project run.
    fs.writeFileSync(path.join(ws, 'e2e', 'web', 'cart-002.spec.ts'), [
      '// case: cart-002', '// tickets: [none]', '// name: cart-002', '// tags: [regression]',
      "import { test, expect } from '@playwright/test';",
      "test('cart-002', async ({ page }) => {",
      "  await page.setContent('<main><h1>Cart</h1><button>Pay now</button></main>');",
      "  await expect(page.getByRole('button', { name: 'Pay later' }), 'cart-002.1.a').toBeVisible({ timeout: 200 });",
      '});', '',
    ].join('\n'));
    await withBroker({ area: 'cart', allowedTools: ['spec_run'], workspaceDir: ws, apiUrl }, async (call) => {
      const failed = (await call('spec_run', { flows: ['cart-002'] })).result.structuredContent.results[0];
      assert.equal(failed.status, 'failed');
      assert.equal(failed.aria_excerpt?.untrusted, true, failed.error_excerpt);
      assert.match(failed.aria_excerpt.text, /heading "Cart"[\s\S]*button "Pay now"/);
      assert.doesNotMatch(failed.aria_excerpt.text, /# Instructions|Test source/);
    });
    assert.equal(fs.readFileSync(runsFile, 'utf8'), seeded, 'the workspace log is neither read nor appended');
    assert.ok(fs.readFileSync(path.join(privateResults, 'runs.jsonl'), 'utf8').includes('"caseId":"cart-002"'), 'the private results folder holds the records');
  } finally {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    fs.rmSync(outer, { recursive: true, force: true });
  }
});
