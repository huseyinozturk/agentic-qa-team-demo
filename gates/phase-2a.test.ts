// Gate for phase 2A: the web app (Vite + React), its API client, helpers, flags and test ids. OWNER-ONLY: do not edit.
// No browser is used here; real browser tests come in phase 2B.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, freePort, tmpdir, startServer, call } from './lib.ts';

const WEB = path.join(ROOT, 'web');
const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const sources = () => walk(path.join(WEB, 'src')).filter((f) => /\.(tsx?|jsx?)$/.test(f)).map((f) => ({ file: path.relative(ROOT, f), text: fs.readFileSync(f, 'utf8') }));
const allText = () => sources().map((s) => s.text).join('\n');

test('web/package.json: dependencies and scripts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(WEB, 'package.json'), 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const d of ['vite', 'react', 'react-dom', 'typescript', '@vitejs/plugin-react']) assert.ok(deps[d], `web/package.json lacks ${d}`);
  for (const s of ['dev', 'build', 'preview', 'typecheck']) assert.ok(pkg.scripts?.[s], `web/package.json lacks the "${s}" script`);
  assert.ok(fs.existsSync(path.join(WEB, 'node_modules/vite')), 'run npm install inside web/');
});

test('typecheck passes', () => {
  const r = spawnSync('npm', ['run', 'typecheck', '--silent'], { cwd: WEB, encoding: 'utf8', timeout: 180000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('build passes and vite preview serves the app', async () => {
  const b = spawnSync('npm', ['run', 'build', '--silent'], { cwd: WEB, encoding: 'utf8', timeout: 240000 });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.ok(fs.existsSync(path.join(WEB, 'dist/index.html')), 'web/dist/index.html missing');
  const port = await freePort();
  const child = spawn(path.join(WEB, 'node_modules/.bin/vite'), ['preview', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: WEB });
  try {
    let html = '';
    for (let i = 0; i < 60 && !html; i++) {
      try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.ok) html = await r.text(); } catch { /* not up yet */ }
      if (!html) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(html, 'vite preview did not answer');
    assert.match(html, /<div id="root"/);
    assert.match(html, /<title>TokenMart<\/title>/);
  } finally { child.kill(); }
});

const REQUIRED = [
  // header
  'nav-home-link', 'nav-cart-link', 'cart-badge', 'nav-signin-link', 'signed-in-email-text', 'build-id-text',
  // sign in
  'email-input', 'send-code-button', 'code-input', 'verify-code-button', 'signin-error-text',
  // home
  'search-input', 'category-select', 'in-stock-checkbox', 'min-price-input', 'max-price-input', 'product-list', 'page-prev-button', 'page-next-button', 'page-indicator-text', 'list-error-text',
  // product
  'product-name-text', 'product-price-text', 'product-stock-text', 'quantity-input', 'add-to-cart-button', 'add-to-cart-error-text', 'back-to-list-link',
  // cart
  'cart-subtotal-text', 'cart-discount-text', 'cart-tax-text', 'cart-total-text', 'campaign-input', 'apply-campaign-button', 'campaign-error-text', 'go-to-checkout-button', 'cart-empty-text',
  // checkout and order
  'payment-method-select', 'pay-button', 'checkout-total-text', 'checkout-error-text', 'order-status-text', 'order-total-text', 'order-paid-text', 'continue-shopping-link',
];
const DYNAMIC = ['product-card-', 'cart-line-', 'cart-line-qty-', 'cart-line-remove-'];

test('test id contract: every required data-testid exists in the source', () => {
  const text = allText();
  for (const id of REQUIRED) assert.ok(text.includes(`data-testid="${id}"`) || text.includes(`'${id}'`), `missing data-testid "${id}"`);
  for (const p of DYNAMIC) assert.ok(new RegExp('data-testid=\\{`' + p + '\\$\\{').test(text), `missing dynamic data-testid with prefix "${p}"`);
});

test('test ids are kebab-case', () => {
  for (const { file, text } of sources()) {
    for (const m of text.matchAll(/data-testid="([^"]+)"/g)) assert.match(m[1], /^[a-z0-9]+(-[a-z0-9]+)*$/, `${file}: "${m[1]}" is not kebab-case`);
    for (const m of text.matchAll(/data-testid=\{`([^`]+)`\}/g)) assert.match(m[1].replace(/\$\{[^}]*\}/g, 'x'), /^[a-z0-9]+(-[a-z0-9]+)*$/, `${file}: "${m[1]}" is not kebab-case`);
  }
});

test('every interactive element has data-testid as its FIRST attribute', () => {
  let count = 0;
  for (const { file, text } of sources().filter((s) => s.file.endsWith('.tsx'))) {
    for (const m of text.matchAll(/<(button|input|select|textarea|a)\b(\s+)(\S*)/g)) {
      count++;
      assert.ok(m[3].startsWith('data-testid'), `${file}: <${m[1]}> must start with data-testid (found "${m[3].slice(0, 30)}")`);
    }
  }
  assert.ok(count >= 25, `expected at least 25 interactive elements, found ${count}`);
});

test('the backend answers browser requests: CORS preflight and simple requests', async () => {
  const dir = tmpdir();
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 's') });
  const req = (method: string, p: string, headers: Record<string, string>) => new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: be.port, method, path: p, headers }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers })); });
    r.on('error', reject); r.end();
  });
  try {
    const pre = await req('OPTIONS', '/cart/items', { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' });
    assert.ok([200, 204].includes(pre.status), `preflight status ${pre.status}`);
    assert.ok(pre.headers['access-control-allow-origin'], 'preflight lacks Access-Control-Allow-Origin');
    const ah = String(pre.headers['access-control-allow-headers']).toLowerCase();
    assert.ok(ah.includes('authorization') && ah.includes('content-type'), `allow-headers was ${ah}`);
    const am = String(pre.headers['access-control-allow-methods']).toUpperCase();
    assert.ok(am.includes('POST') && am.includes('DELETE'), `allow-methods was ${am}`);
    const get = await req('GET', '/health', { Origin: 'http://localhost:5173' });
    assert.equal(get.status, 200);
    assert.ok(get.headers['access-control-allow-origin'], 'simple GET lacks Access-Control-Allow-Origin');
  } finally { await be.stop(); }
});

test('format helpers: money, badge count, page count', async () => {
  const f = await import(path.join(WEB, 'src/format.ts'));
  assert.equal(f.formatCents(0), 'USD 0.00');
  assert.equal(f.formatCents(5), 'USD 0.05');
  assert.equal(f.formatCents(1083), 'USD 10.83');
  assert.equal(f.formatCents(4990), 'USD 49.90');
  assert.equal(f.formatCents(100000), 'USD 1000.00');
  assert.equal(f.cartBadgeCount({ lines: [{ qty: 2 }, { qty: 3 }] }), 5);
  assert.equal(f.cartBadgeCount({ lines: [] }), 0);
  assert.equal(f.pageCount(31, 10), 4);
  assert.equal(f.pageCount(30, 10), 3);
  assert.equal(f.pageCount(0, 10), 1);
});

test('API client against the real backend', async () => {
  const dir = tmpdir();
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 's') });
  try {
    const { createApi, ApiError } = await import(path.join(WEB, 'src/api.ts'));
    const api = createApi(be.base);
    const rejects = async (p: Promise<unknown>, status: number, code: string) => {
      await assert.rejects(p, (e: any) => { assert.ok(e instanceof ApiError, 'must throw an ApiError'); assert.equal(e.status, status); assert.equal(e.code, code); return true; });
    };

    assert.ok((await api.categories()).some((c: any) => c.id === 'outdoor'));
    const page = await api.listProducts({ page: 1, pageSize: 5 });
    assert.equal(page.items.length, 5);
    assert.ok(page.total >= 30);
    assert.equal((await api.listProducts({ q: 'lamp' })).items[0].name, 'Desk Lamp');
    assert.equal((await api.getProduct('p-1001')).name, 'Trail Backpack');
    await rejects(api.getProduct('nope'), 404, 'not_found');

    await rejects(api.getCart(), 401, 'unauthorized');                                  // not signed in yet
    await api.requestCode('web@example.test');
    await rejects(api.verifyCode('web@example.test', '000000'), 401, 'invalid_code');
    const mail = await (await fetch(`${be.base}/admin/mailbox?email=web@example.test`)).json() as any;
    const token = await api.verifyCode('web@example.test', mail.items[0].code);
    assert.ok(typeof token === 'string' && token.length > 5);
    assert.equal(api.getToken(), token);

    let cart = await api.addToCart('p-1003', 2);
    assert.equal(cart.subtotalCents, 2000);
    await rejects(api.addToCart('p-1003', 9), 400, 'quantity_limit');
    cart = await api.applyCampaign('SAVE10');
    assert.equal(cart.discountCents, 200);
    await rejects(api.applyCampaign('OLD20'), 400, 'campaign_expired');
    await rejects(api.applyCampaign('NOPE'), 404, 'campaign_unknown');
    cart = await api.removeFromCart('p-1003');
    assert.equal(cart.lines.length, 0);
    assert.equal((await api.getCart()).lines.length, 0);
    for (const m of ['checkout', 'getOrder', 'getFlags', 'setToken']) assert.equal(typeof api[m], 'function', `api.${m} must exist`);
  } finally { await be.stop(); }
});

test('flags: loadFlags reads GET /flags, isFlagOn is false for unknown ids', async () => {
  const dir = tmpdir();
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 's') });
  try {
    const { createApi } = await import(path.join(WEB, 'src/api.ts'));
    const { loadFlags, isFlagOn } = await import(path.join(WEB, 'src/flags.ts'));
    const api = createApi(be.base);
    let flags = await loadFlags(api);
    assert.equal(isFlagOn(flags, 'MODE-slow-search'), false);
    assert.equal(isFlagOn(flags, 'no-such-flag'), false);
    await call('POST', `${be.base}/admin/flags`, { on: ['MODE-slow-search'] });
    flags = await loadFlags(api);
    assert.equal(isFlagOn(flags, 'MODE-slow-search'), true);
    const down = createApi('http://127.0.0.1:1');                                       // backend unreachable: flags default to all off, no crash
    assert.deepEqual(await loadFlags(down), {});
  } finally { await be.stop(); }
});

test('files that Node must be able to import are free of JSX and Vite-only code', () => {
  for (const f of ['api.ts', 'format.ts', 'flags.ts']) {
    const t = fs.readFileSync(path.join(WEB, 'src', f), 'utf8');
    assert.ok(!/import\.meta\.env/.test(t), `${f} must not use import.meta.env (pass config in as arguments)`);
    assert.ok(!/from\s+['"]react/.test(t), `${f} must not import React`);
    assert.ok(!/localStorage|document\.|window\./.test(t), `${f} must not touch the browser (it also runs in Node)`);
  }
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
