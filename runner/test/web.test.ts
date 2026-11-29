// Tests for the web surface support: header parsing, every lint rule, list
// output, recorded replay, lock refusal. Lint fixtures are small temp folders.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseSpecHeader, loadWebFlows } from '../src/webflows.ts';
import { lintWeb } from '../src/weblint.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'web-runner-test-'));
tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const writeSpec = (dir: string, name: string, header: string, body: string): string => {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, `${header}\n${body}\n`);
  return p;
};
const GOOD_HEADER = [
  '// case: fake-001',
  '// tickets: [TM-104]',
  '// name: A fake spec for lint tests',
  '// tags: [regression]',
].join('\n');
const GOOD_BODY = "import { test, expect } from '@playwright/test';\n\ntest('cart badge', async ({ page }) => {\n  await expect(page.getByTestId('cart-badge')).toHaveText('0');\n});";

function withWebDir(dir: string, fn: () => void): void {
  const old = process.env.E2E_WEB_DIR;
  process.env.E2E_WEB_DIR = dir;
  try {
    fn();
  } finally {
    if (old === undefined) delete process.env.E2E_WEB_DIR;
    else process.env.E2E_WEB_DIR = old;
  }
}

test('parseSpecHeader reads the four header lines', () => {
  const h = parseSpecHeader(['// case: cart-002', '// tickets: [TM-104, TM-105]', '// name: Cart totals', '// tags: [regression]', ''].join('\n'));
  assert.equal(h.caseId, 'cart-002');
  assert.deepEqual(h.tickets, ['TM-104', 'TM-105']);
  assert.equal(h.name, 'Cart totals');
  assert.deepEqual(h.tags, ['regression']);
});

test('parseSpecHeader on a file without a header returns empties', () => {
  const h = parseSpecHeader("import { test } from '@playwright/test';\ntest('x', () => {});\n");
  assert.equal(h.caseId, '');
  assert.deepEqual(h.tickets, []);
  assert.equal(h.name, '');
  assert.deepEqual(h.tags, []);
});

test('lint: a valid spec is clean', () => {
  const dir = tmp();
  writeSpec(dir, 'fake-001-clean.spec.ts', GOOD_HEADER, GOOD_BODY);
  withWebDir(dir, () => {
    const r = lintWeb();
    assert.deepEqual(r.errors, []);
    assert.equal(r.specs, 1);
    assert.ok(r.ids >= 1);
  });
});

test('lint: header problems are named (case, tickets, tags, file name, duplicates)', () => {
  const dir = tmp();
  const badHeader = ['// case: NOT-VALID', '// tickets: [XX-1]', '// name: Bad spec', '// tags: []'].join('\n');
  writeSpec(dir, 'wrong-name.spec.ts', badHeader, GOOD_BODY);
  writeSpec(dir, 'fake-001-dup.spec.ts', GOOD_HEADER, GOOD_BODY);
  writeSpec(dir, 'fake-001-dup2.spec.ts', GOOD_HEADER, GOOD_BODY); // duplicate case id
  withWebDir(dir, () => {
    const r = lintWeb();
    const all = r.errors.join('\n');
    assert.match(all, /header "case"/);
    assert.match(all, /header "tickets"/);
    assert.match(all, /header "tags"/);
    assert.match(all, /file name should start with the case id/);
    assert.match(all, /duplicate case id/);
    assert.notEqual(r.errors.length, 0);
  });
});

test('lint: a selector that is not a data-testid in web/src is named', () => {
  const dir = tmp();
  writeSpec(
    dir,
    'fake-001-selector.spec.ts',
    GOOD_HEADER,
    "import { test, expect } from '@playwright/test';\ntest('x', async ({ page }) => {\n  await page.getByTestId('does-not-exist-button').click();\n});",
  );
  withWebDir(dir, () => {
    const r = lintWeb();
    assert.match(r.errors.join('\n'), /selector "does-not-exist-button" is not a data-testid in web\/src/);
  });
});

test('lint: dynamic selectors match the dynamic prefixes in web/src', () => {
  const dir = tmp();
  writeSpec(
    dir,
    'fake-001-dynamic.spec.ts',
    GOOD_HEADER,
    "import { test, expect } from '@playwright/test';\ntest('x', async ({ page }) => {\n  await expect(page.getByTestId('product-card-p-1003')).toBeVisible();\n  await expect(page.getByTestId('cart-line-remove-p-1003')).toBeVisible();\n});",
  );
  withWebDir(dir, () => {
    assert.deepEqual(lintWeb().errors, []);
  });
});

test('lint: forbidden words are named (skip, fixme, only, waitForTimeout, pause)', () => {
  const dir = tmp();
  const words: [string, string][] = [
    ['skip', "test.skip('a', async ({ page }) => {});"],
    ['fixme', "test.fixme('b', async ({ page }) => {});"],
    ['only', "test.only('c', async ({ page }) => {});"],
    ['sleep', 'await page.waitForTimeout(3000);'],
    ['pause', 'await page.pause();'],
  ];
  let i = 0;
  for (const [, snippet] of words) {
    i += 1;
    writeSpec(dir, `fake-00${i}-word.spec.ts`, GOOD_HEADER.replace('fake-001', `fake-00${i}`), `import { test } from '@playwright/test';\n${snippet}`);
  }
  withWebDir(dir, () => {
    const all = lintWeb().errors.join('\n');
    assert.match(all, /test\.skip hides a failure/);
    assert.match(all, /test\.fixme hides a failure/);
    assert.match(all, /\.only\(\) runs just one test/);
    assert.match(all, /waitForTimeout hides flakiness/);
    assert.match(all, /page\.pause is not allowed/);
  });
});

test('lint: [none] is a valid ticket list, alone only', () => {
  const dir = tmp();
  const header = (n: number, tickets: string) => GOOD_HEADER.replace('fake-001', `fake-00${n}`).replace(/^\/\/ tickets:.*$/m, `// tickets: ${tickets}`);
  writeSpec(dir, 'fake-001-none.spec.ts', header(1, '[none]'), GOOD_BODY);
  withWebDir(dir, () => assert.deepEqual(lintWeb().errors, []));
  writeSpec(dir, 'fake-002-mixed.spec.ts', header(2, '[none, TM-104]'), GOOD_BODY);
  writeSpec(dir, 'fake-003-empty.spec.ts', header(3, '[]'), GOOD_BODY);
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 2, errors.join('\n'));
    for (const e of errors) assert.match(e, /header "tickets"/);
  });
});

test('lint: an /admin/ call in a spec is refused; a comment is not a call', () => {
  const dir = tmp();
  const body = (line: string) => `import { test } from '@playwright/test';\nimport { API_URL, apiCall } from './support.ts';\ntest('x', async () => {\n  ${line}\n});`;
  writeSpec(dir, 'fake-001-ok.spec.ts', GOOD_HEADER, body("// the runner calls /admin/reset\n  await apiCall('GET', '/products');"));
  withWebDir(dir, () => assert.deepEqual(lintWeb().errors, []));
  writeSpec(dir, 'fake-002-a.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-002'), body("await apiCall('POST', '/admin/config', { body: {} });"));
  writeSpec(dir, 'fake-003-b.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-003'), body('await fetch(`${API_URL}/admin/reset`);'));
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 2, errors.join('\n'));
    for (const e of errors) assert.match(e, /an \/admin\/ call changes the shared environment/);
  });
});

test('lint: withSellersMode takes a valid mode, never none', () => {
  const dir = tmp();
  const body = (mode: string) => `import { withSellersMode } from './support.ts';\n\ntest('x', async () => {\n  await withSellersMode('${mode}', async () => {});\n});`;
  writeSpec(dir, 'fake-001-ok.spec.ts', GOOD_HEADER, body('stale-feed'));
  withWebDir(dir, () => assert.deepEqual(lintWeb().errors, []));
  writeSpec(dir, 'fake-002-none.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-002'), body('none'));
  writeSpec(dir, 'fake-003-bad.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-003'), body('old-feed'));
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 2, errors.join('\n'));
    assert.match(errors.join('\n'), /withSellersMode\('none'\) is refused/);
    assert.match(errors.join('\n'), /sellers mode "old-feed" is not valid/);
  });
});

test('lint: a direct setPaymentMode call is refused and points to withPaymentMode', () => {
  const dir = tmp();
  writeSpec(
    dir,
    'fake-001-mode.spec.ts',
    GOOD_HEADER,
    "import { setPaymentMode } from './support.ts';\n\ntest('x', async () => {\n  await setPaymentMode('decline');\n});",
  );
  withWebDir(dir, () => {
    assert.match(lintWeb().errors.join('\n'), /setPaymentMode\(\) changes shared payment state - use withPaymentMode/);
  });
});

test('lint: withPaymentMode("none") is refused in any quote style and spacing', () => {
  const dir = tmp();
  const body = (call: string) =>
    `import { withPaymentMode } from './support.ts';\n\ntest('x', async () => {\n  await ${call};\n});`;
  writeSpec(dir, 'fake-001-mode.spec.ts', GOOD_HEADER, body("withPaymentMode('none', async () => {})"));
  writeSpec(dir, 'fake-002-mode.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-002'), body('withPaymentMode( "none" , async () => {})'));
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 2, errors.join('\n'));
    for (const e of errors) {
      assert.match(e, /withPaymentMode\('none'\) is refused/);
      assert.match(e, /must not neutralise the payment mode in effect/);
      assert.match(e, /run under it and report the failure/);
    }
  });
});

test('lint: an unknown payment mode literal is named, a known one is clean', () => {
  const dir = tmp();
  const body = (mode: string) =>
    `import { withPaymentMode } from './support.ts';\n\ntest('x', async () => {\n  await withPaymentMode('${mode}', async () => {});\n});`;
  writeSpec(dir, 'fake-001-mode.spec.ts', GOOD_HEADER, body('approved'));
  writeSpec(dir, 'fake-002-mode.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-002'), body('decline'));
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /payment mode "approved" is not valid/);
    assert.match(errors[0], /valid modes: none, decline, timeout/);
  });
});

test('lint: a direct setShippingMode call is refused and points to withShippingMode', () => {
  const dir = tmp();
  writeSpec(
    dir,
    'fake-001-mode.spec.ts',
    GOOD_HEADER,
    "import { setShippingMode } from './support.ts';\n\ntest('x', async () => {\n  await setShippingMode('outage');\n});",
  );
  withWebDir(dir, () => {
    assert.match(lintWeb().errors.join('\n'), /setShippingMode\(\) changes shared carrier state - use withShippingMode/);
  });
});

test('lint: withShippingMode("none") is refused in any quote style and spacing', () => {
  const dir = tmp();
  const body = (call: string) =>
    `import { withShippingMode } from './support.ts';\n\ntest('x', async () => {\n  await ${call};\n});`;
  writeSpec(dir, 'fake-001-mode.spec.ts', GOOD_HEADER, body("withShippingMode('none', async () => {})"));
  writeSpec(dir, 'fake-002-mode.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-002'), body('withShippingMode( "none" , async () => {})'));
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 2, errors.join('\n'));
    for (const e of errors) {
      assert.match(e, /withShippingMode\('none'\) is refused/);
      assert.match(e, /must not neutralise the shipping mode in effect/);
      assert.match(e, /run under it and report the failure/);
    }
  });
});

test('lint: an unknown shipping mode literal is named, a known one is clean', () => {
  const dir = tmp();
  const body = (mode: string) =>
    `import { withShippingMode } from './support.ts';\n\ntest('x', async () => {\n  await withShippingMode('${mode}', async () => {});\n});`;
  writeSpec(dir, 'fake-001-mode.spec.ts', GOOD_HEADER, body('delivered'));
  writeSpec(dir, 'fake-002-mode.spec.ts', GOOD_HEADER.replace('fake-001', 'fake-002'), body('lost-package'));
  withWebDir(dir, () => {
    const errors = lintWeb().errors;
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /shipping mode "delivered" is not valid/);
    assert.match(errors[0], /valid modes: none, delayed-scans, lost-package/);
  });
});

test('lint: smoke or critical tags need the owner allowlist', () => {
  const dir = tmp();
  writeSpec(dir, 'fake-001-smoke.spec.ts', GOOD_HEADER.replace('[regression]', '[smoke]'), GOOD_BODY);
  withWebDir(dir, () => {
    const all = lintWeb().errors.join('\n');
    assert.match(all, /tag "smoke" needs the owner to list fake-001 in e2e\/smoke-allowlist\.json/);
  });
});

test('loadWebFlows: the real specs parse with the required case ids', () => {
  const flows = loadWebFlows();
  const ids = flows.map((f) => f.caseId);
  for (const need of ['signin-001', 'catalog-001', 'cart-001', 'cart-002', 'checkout-001', 'checkout-002'])
    assert.ok(ids.includes(need), `missing ${need}`);
  assert.ok(flows.every((f) => f.framework === 'playwright'));
  assert.ok(flows.every((f) => f.tickets.every((t) => /^TM-\d+$/.test(t))));
  assert.ok(flows.every((f) => f.tags.includes('regression')));
});

test('recorded replay of a web recording writes web records and exits 0', () => {
  const dir = tmp();
  const rec = path.join(ROOT, 'gates/fixtures/web-recording-min.json');
  const r = spawnSync(
    'node',
    ['runner/src/cli.ts', 'run', '--surface', 'web', '--mode', 'recorded', '--flow', 'signin-001', '--recording', rec],
    { cwd: ROOT, env: { ...process.env, MOCK_RESULTS_DIR: dir, MOCK_LOCK_FILE: path.join(dir, 'run.lock') }, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const runs = fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].caseId, 'signin-001');
  assert.equal(runs[0].surface, 'web');
  assert.equal(runs[0].platform, 'web-chromium');
  assert.equal(runs[0].mode, 'recorded');
  assert.equal(runs[0].ok, true);
  assert.ok(runs[0].build, 'records need a build field');
  assert.ok(runs[0].logPath.endsWith('playwright.log'));
});

test('a live batch records the integration modes and copies a failing page snapshot', async () => {
  const dir = tmp();
  const specs = path.join(dir, 'specs');
  const results = path.join(dir, 'results');
  const output = path.join(dir, 'pw-output');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const id of ['fake-001', 'fake-002'])
    writeSpec(specs, `${id}-live.spec.ts`, GOOD_HEADER.replace('fake-001', id), GOOD_BODY);

  const pageText = '- heading "Sign in" [level=1]\n- textbox "Email"\n'.repeat(20);
  fs.writeFileSync(
    path.join(bin, 'npx'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({ suites: [{ specs: [{ tests: [{ results: [{ status: 'failed', error: { message: 'Expected: Tax USD 0.83 Received: Tax USD 0.82' } }] }] }] }] }));
if (process.argv.slice(2).join(' ').includes('fake-001')) {
  const snapshot = path.join(process.env.PW_OUTPUT_DIR, 'fake-001', 'web-chromium');
  fs.mkdirSync(snapshot, { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'error-context.md'), ${JSON.stringify(pageText)});
}
`,
    { mode: 0o755 },
  );

  const stubMode = async (mode: string): Promise<{ server: Server; port: number }> => {
    const server = createServer((req, res) => {
      if (req.url === '/admin/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ mode }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, port: (server.address() as AddressInfo).port };
  };

  // the backend the runner resets before each spec
  const backend = createServer((req, res) => {
    if (req.method === 'POST' && (req.url === '/admin/reset' || req.url === '/admin/sync')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/admin/reset' ? { reset: true } : { imported: 0, updated: 0, skipped: 0 }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));

  const payment = await stubMode('timeout');
  const sellers = await stubMode('none');
  const silent = await stubMode('none');
  await new Promise<void>((resolve) => silent.server.close(() => resolve())); // this port now answers nothing

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    MOCK_RESULTS_DIR: results,
    MOCK_LOCK_FILE: path.join(dir, 'run.lock'),
    PW_OUTPUT_DIR: output,
    E2E_WEB_DIR: specs,
    BE_PORT: String((backend.address() as AddressInfo).port),
    PAYMENT_PORT: String(payment.port),
    SELLERS_PORT: String(sellers.port),
    SHIPPING_PORT: String(silent.port),
  };
  // async, not spawnSync: the stub servers live in this process and must answer
  const cli = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('node', ['runner/src/cli.ts', ...args], { cwd: ROOT, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  try {
    const r = await cli(['run', '--surface', 'web', '--suite', 'regression', '--mode', 'live']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const runs = fs
      .readFileSync(path.join(results, 'runs.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(runs.length, 2);
    for (const rec of runs)
      assert.deepEqual(rec.integrationModes, { payment: 'timeout', sellers: 'none', shipping: 'unknown' });

    const withContext = runs.find((x: any) => x.caseId === 'fake-001');
    assert.equal(withContext.ok, false);
    assert.equal(withContext.contextPath, path.relative(ROOT, path.join(results, 'artifacts', withContext.runId, 'error-context.md')));
    assert.ok(fs.existsSync(path.join(ROOT, withContext.contextPath)), 'the snapshot is copied next to the log');
    assert.equal(withContext.pageText, pageText.slice(0, 400));

    const withoutContext = runs.find((x: any) => x.caseId === 'fake-002');
    assert.equal(withoutContext.ok, false);
    assert.ok(!('contextPath' in withoutContext), 'no snapshot: no contextPath');
    assert.ok(!('pageText' in withoutContext), 'no snapshot: no pageText');

    const rep = await cli(['report']);
    assert.equal(rep.status, 0, rep.stdout + rep.stderr);
    const lines = rep.stdout.split('\n');
    assert.ok(
      lines.some((l) => l.startsWith('FAIL') && l.includes('fake-001') && l.includes(withContext.contextPath)),
      `the FAIL line names the context path:\n${rep.stdout}`,
    );
    assert.ok(
      lines.some((l) => l.startsWith('FAIL') && l.includes('fake-002') && !l.includes('context:')),
      `a case without a snapshot has no context path:\n${rep.stdout}`,
    );

    const out = path.join(dir, 'nightly.md');
    const nightly = await cli(['report', '--nightly', '--out', out]);
    assert.equal(nightly.status, 0, nightly.stdout + nightly.stderr);
    const text = fs.readFileSync(out, 'utf8');
    assert.equal(text.match(/Integration modes/g)?.length, 1, 'the modes are listed once');
    assert.match(text, /payment `timeout`, sellers `none`, shipping `unknown`/);
  } finally {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await new Promise<void>((resolve) => payment.server.close(() => resolve()));
    await new Promise<void>((resolve) => sellers.server.close(() => resolve()));
  }
});

test('a live batch resets the backend before every spec', async () => {
  const dir = tmp();
  const specs = path.join(dir, 'specs');
  const results = path.join(dir, 'results');
  const bin = path.join(dir, 'bin');
  const order = path.join(dir, 'order.log');
  fs.mkdirSync(bin, { recursive: true });
  for (const id of ['fake-001', 'fake-002', 'fake-003'])
    writeSpec(specs, `${id}-live.spec.ts`, GOOD_HEADER.replace('fake-001', id), GOOD_BODY);

  // the fake driver records which spec it ran and answers a passing result
  fs.writeFileSync(
    path.join(bin, 'npx'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = process.argv.slice(2).find((a) => a.includes('fake-'));
fs.appendFileSync(${JSON.stringify(order)}, 'spec ' + path.basename(file) + '\\n');
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({ suites: [{ specs: [{ tests: [{ results: [{ status: 'passed' }] }] }] }] }));
`,
    { mode: 0o755 },
  );

  // the fake backend counts resets and records their order against the specs
  // like the real backend, a reset puts the flags back to the scenario defaults;
  // a flag switched on at runtime must be back on when each spec starts
  let resets = 0;
  let flags: Record<string, boolean> = { 'WEB-cart-badge-stale': true, 'BE-rounding-error': false };
  const json = (res: import('node:http').ServerResponse, body: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const backend = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/admin/reset') {
      resets += 1;
      flags = { 'WEB-cart-badge-stale': false, 'BE-rounding-error': false };
      json(res, { reset: true });
    } else if (req.method === 'GET' && req.url === '/flags') {
      json(res, { flags });
    } else if (req.method === 'POST' && req.url === '/admin/flags') {
      let raw = '';
      req.on('data', (d) => (raw += d)).on('end', () => {
        const b = JSON.parse(raw) as { on?: string[]; off?: string[] };
        for (const k of b.on ?? []) flags[k] = true;
        for (const k of b.off ?? []) flags[k] = false;
        fs.appendFileSync(order, `reset flags-on:${Object.keys(flags).filter((k) => flags[k]).join(',')}\n`);
        json(res, { flags });
      });
    } else if (req.method === 'POST' && req.url === '/admin/sync') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ imported: 0, updated: 0, skipped: 0 }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    MOCK_RESULTS_DIR: results,
    MOCK_LOCK_FILE: path.join(dir, 'run.lock'),
    E2E_WEB_DIR: specs,
    BE_PORT: String((backend.address() as AddressInfo).port),
    PAYMENT_PORT: '1',
    SELLERS_PORT: '1',
    SHIPPING_PORT: '1',
  };
  const cli = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('node', ['runner/src/cli.ts', ...args], { cwd: ROOT, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  try {
    const r = await cli(['run', '--surface', 'web', '--suite', 'regression', '--mode', 'live']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(resets, 3, 'one reset per spec');
    const entries = fs.readFileSync(order, 'utf8').trim().split('\n');
    assert.deepEqual(
      entries,
      [
        'reset flags-on:WEB-cart-badge-stale', 'spec fake-001-live.spec.ts',
        'reset flags-on:WEB-cart-badge-stale', 'spec fake-002-live.spec.ts',
        'reset flags-on:WEB-cart-badge-stale', 'spec fake-003-live.spec.ts',
      ],
      'the reset happens before each spec, not once per batch, and keeps the runtime flags',
    );
    const runs = fs.readFileSync(path.join(results, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(runs.length, 3);
    assert.ok(runs.every((x) => x.ok === true), 'all three specs pass');
  } finally {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
});

test('the run lock covers the browser: a held lock refuses with the owner name', () => {
  const dir = tmp();
  const lockFile = path.join(dir, 'run.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ owner: 'automation-engineer', startedAt: new Date().toISOString(), pid: process.pid }));
  const r = spawnSync(
    'node',
    ['runner/src/cli.ts', 'run', '--surface', 'web', '--mode', 'recorded', '--flow', 'signin-001', '--recording', path.join(ROOT, 'gates/fixtures/web-recording-min.json')],
    { cwd: ROOT, env: { ...process.env, MOCK_RESULTS_DIR: path.join(dir, 'results'), MOCK_LOCK_FILE: lockFile }, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(r.status, 3);
  assert.match(r.stderr, /automation-engineer/);
});
