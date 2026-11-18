// Gate for phase 1B: the SQLite backend, its failure modes and its seeded bugs. OWNER-ONLY: do not edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, control, startServer, call, login, type Server } from './lib.ts';

const ALL_FLAGS = ['BE-pagination-off-by-one', 'BE-oversell-race', 'BE-stale-price', 'BE-campaign-expired-applied', 'BE-campaign-stacks-twice', 'BE-rounding-error', 'MODE-slow-search', 'MODE-error-category'];

async function boot(extra: Record<string, string> = {}): Promise<{ s: Server; dir: string; db: string }> {
  const dir = tmpdir();
  const db = path.join(dir, 'be.sqlite');
  const s = await startServer('be/server.ts', { BE_DB: db, MOCK_STATE_DIR: path.join(dir, 'state'), SLOW_SEARCH_MS: '1500', ...extra });
  return { s, dir, db };
}
const setFlags = (base: string, on: string[] = [], off: string[] = []) => call('POST', `${base}/admin/flags`, { on, off });
const reset = (base: string) => call('POST', `${base}/admin/reset`);

test('all flags exist in the real registry with the right kind', () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/registry.yaml'), 'utf8');
  for (const id of ALL_FLAGS) assert.ok(t.includes(`id: ${id}`), `registry lacks ${id}`);
  const r = control(['registry', 'validate'], { BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml') });
  assert.equal(r.status, 0, r.stderr);
});

test('seed data: real SQLite file, categories, products, campaigns', async () => {
  const { s, db } = await boot();
  try {
    const cats = await call('GET', `${s.base}/categories`);
    assert.equal(cats.status, 200);
    const names = (cats.body.items as { id: string }[]).map((c) => c.id);
    for (const c of ['outdoor', 'garden', 'electronics', 'kitchen', 'books']) assert.ok(names.includes(c), `category ${c} missing`);
    const p = await call('GET', `${s.base}/products/p-1001`);
    assert.equal(p.body.name, 'Trail Backpack');
    assert.equal(p.body.priceCents, 4990);
    assert.equal(p.body.stock, 5);
    assert.equal(p.body.category, 'outdoor');
    const lamp = await call('GET', `${s.base}/products/p-1003`);
    assert.equal(lamp.body.name, 'Desk Lamp');
    assert.equal(lamp.body.priceCents, 1000);
    const all = await call('GET', `${s.base}/products?pageSize=100&page=1`);
    assert.ok(all.body.total >= 30, `need at least 30 products, got ${all.body.total}`);
    const { DatabaseSync } = await import('node:sqlite');
    const d = new DatabaseSync(db);
    const row = d.prepare('SELECT count(*) AS n FROM products').get() as { n: number };
    assert.ok(row.n >= 30, 'the products table must hold the seed products');
    d.close();
  } finally { await s.stop(); }
});

test('health and flags: everything is off by default', async () => {
  const { s } = await boot();
  try {
    assert.equal((await call('GET', `${s.base}/health`)).body.ok, true);
    const f = (await call('GET', `${s.base}/flags`)).body.flags as Record<string, boolean>;
    for (const id of ALL_FLAGS) assert.equal(f[id], false, `${id} should default to false`);
  } finally { await s.stop(); }
});

test('admin flags: turning flags on and off is reflected by GET /flags', async () => {
  const { s } = await boot();
  try {
    await setFlags(s.base, ['BE-stale-price', 'MODE-slow-search']);
    let f = (await call('GET', `${s.base}/flags`)).body.flags;
    assert.equal(f['BE-stale-price'], true);
    assert.equal(f['MODE-slow-search'], true);
    await setFlags(s.base, [], ['BE-stale-price']);
    f = (await call('GET', `${s.base}/flags`)).body.flags;
    assert.equal(f['BE-stale-price'], false);
    const bad = await setFlags(s.base, ['no-such-flag']);
    assert.equal(bad.status, 400);
  } finally { await s.stop(); }
});

test('sign in with the fixed code, a wrong code is refused', async () => {
  const { s } = await boot();
  try {
    await call('POST', `${s.base}/otp/request`, { email: 'a@example.test' });
    assert.equal((await call('POST', `${s.base}/otp/verify`, { email: 'a@example.test', code: '000000' })).status, 401);
    assert.ok((await login(s.base)).length > 5);
    assert.equal((await call('GET', `${s.base}/cart`)).status, 401);              // no token
  } finally { await s.stop(); }
});

test('BE-pagination-off-by-one: page 2 starts one item late when ON', async () => {
  const { s } = await boot();
  try {
    const ids = ((await call('GET', `${s.base}/products?pageSize=100&page=1`)).body.items as { id: string }[]).map((p) => p.id).sort();
    const page2 = async () => ((await call('GET', `${s.base}/products?pageSize=10&page=2`)).body.items as { id: string }[]).map((p) => p.id);
    assert.equal((await page2())[0], ids[10], 'OFF: page 2 starts at the 11th product (ordered by id)');
    await setFlags(s.base, ['BE-pagination-off-by-one']);
    assert.equal((await page2())[0], ids[11], 'ON: page 2 skips the first product');
  } finally { await s.stop(); }
});

test('MODE-slow-search: search takes at least 1.4 s when ON', async () => {
  const { s } = await boot();
  try {
    const off = await call('GET', `${s.base}/products?q=lamp`);
    assert.ok(off.body.items.length >= 1 && off.ms < 800, `OFF should be fast, was ${off.ms} ms`);
    await setFlags(s.base, ['MODE-slow-search']);
    const on = await call('GET', `${s.base}/products?q=lamp`);
    assert.ok(on.ms >= 1400, `ON should be slow, was ${on.ms} ms`);
    assert.equal(on.status, 200);
  } finally { await s.stop(); }
});

test('MODE-error-category: the garden category fails with 500 when ON', async () => {
  const { s } = await boot();
  try {
    assert.equal((await call('GET', `${s.base}/products?category=garden`)).status, 200);
    await setFlags(s.base, ['MODE-error-category']);
    const r = await call('GET', `${s.base}/products?category=garden`);
    assert.equal(r.status, 500);
    assert.equal(r.body.error, 'category_unavailable');
    assert.equal((await call('GET', `${s.base}/products?category=outdoor`)).status, 200);   // other categories are fine
  } finally { await s.stop(); }
});

test('cart: lines, subtotal, tax 8.25 percent half up, total', async () => {
  const { s } = await boot();
  try {
    const t = await login(s.base);
    const r = await call('POST', `${s.base}/cart/items`, { productId: 'p-1003', qty: 1 }, t);
    assert.equal(r.status, 200);
    const c = r.body.cart;
    assert.deepEqual(c.lines.map((l: any) => [l.productId, l.qty, l.unitPriceCents, l.lineCents]), [['p-1003', 1, 1000, 1000]]);
    assert.equal(c.subtotalCents, 1000);
    assert.equal(c.discountCents, 0);
    assert.equal(c.taxCents, 83);                                                // 1000 x 8.25% = 82.5 -> 83 (half up)
    assert.equal(c.totalCents, 1083);
    const del = await call('DELETE', `${s.base}/cart/items/p-1003`, undefined, t);
    assert.equal(del.status, 200);
    assert.equal((await call('GET', `${s.base}/cart`, undefined, t)).body.cart.lines.length, 0);
  } finally { await s.stop(); }
});

test('BE-rounding-error: tax is floored when ON', async () => {
  const { s } = await boot();
  try {
    const t = await login(s.base);
    await setFlags(s.base, ['BE-rounding-error']);
    const c = (await call('POST', `${s.base}/cart/items`, { productId: 'p-1003', qty: 1 }, t)).body.cart;
    assert.equal(c.taxCents, 82);
    assert.equal(c.totalCents, 1082);
  } finally { await s.stop(); }
});

test('BE-oversell-race: stock is not respected when ON', async () => {
  const { s } = await boot();
  try {
    const t = await login(s.base);
    assert.equal((await call('POST', `${s.base}/cart/items`, { productId: 'p-1001', qty: 5 }, t)).status, 200);   // stock is exactly 5
    const off = await call('POST', `${s.base}/cart/items`, { productId: 'p-1001', qty: 1 }, t);
    assert.equal(off.status, 409);
    assert.equal(off.body.error, 'insufficient_stock');
    await setFlags(s.base, ['BE-oversell-race']);
    const on = await call('POST', `${s.base}/cart/items`, { productId: 'p-1001', qty: 1 }, t);
    assert.equal(on.status, 200);
    assert.equal(on.body.cart.lines[0].qty, 6);
  } finally { await s.stop(); }
});

test('BE-stale-price: the cart keeps the old price after a price change when ON', async () => {
  for (const on of [false, true]) {
    const { s } = await boot();
    try {
      const t = await login(s.base);
      if (on) await setFlags(s.base, ['BE-stale-price']);
      await call('POST', `${s.base}/cart/items`, { productId: 'p-1003', qty: 1 }, t);
      assert.equal((await call('POST', `${s.base}/admin/price`, { productId: 'p-1003', priceCents: 1500 })).status, 200);
      const line = (await call('GET', `${s.base}/cart`, undefined, t)).body.cart.lines[0];
      assert.equal(line.unitPriceCents, on ? 1000 : 1500, `flag ${on ? 'ON' : 'OFF'}`);
    } finally { await s.stop(); }
  }
});

test('campaigns: SAVE10 gives 10 percent; OLD20 is expired', async () => {
  const { s } = await boot();
  try {
    const t = await login(s.base);
    await call('POST', `${s.base}/cart/items`, { productId: 'p-1003', qty: 10 }, t);            // subtotal 10000
    const ok = await call('POST', `${s.base}/cart/campaign`, { code: 'SAVE10' }, t);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.cart.discountCents, 1000);
    const old = await call('POST', `${s.base}/cart/campaign`, { code: 'OLD20' }, t);
    assert.equal(old.status, 400);
    assert.equal(old.body.error, 'campaign_expired');
    assert.equal((await call('POST', `${s.base}/cart/campaign`, { code: 'NOPE' }, t)).status, 404);
  } finally { await s.stop(); }
});

test('BE-campaign-expired-applied: the expired code works when ON', async () => {
  const { s } = await boot();
  try {
    const t = await login(s.base);
    await setFlags(s.base, ['BE-campaign-expired-applied']);
    await call('POST', `${s.base}/cart/items`, { productId: 'p-1003', qty: 10 }, t);
    const r = await call('POST', `${s.base}/cart/campaign`, { code: 'OLD20' }, t);
    assert.equal(r.status, 200);
    assert.equal(r.body.cart.discountCents, 2000);
  } finally { await s.stop(); }
});

test('BE-campaign-stacks-twice: the discount is applied twice when ON', async () => {
  const { s } = await boot();
  try {
    const t = await login(s.base);
    await setFlags(s.base, ['BE-campaign-stacks-twice']);
    await call('POST', `${s.base}/cart/items`, { productId: 'p-1003', qty: 10 }, t);
    const r = await call('POST', `${s.base}/cart/campaign`, { code: 'SAVE10' }, t);
    assert.equal(r.body.cart.discountCents, 2000);
  } finally { await s.stop(); }
});

test('persistence: the database survives a restart, admin reset reseeds it', async () => {
  const { s, dir, db } = await boot();
  const t = await login(s.base);
  await call('POST', `${s.base}/cart/items`, { productId: 'p-1003', qty: 2 }, t);
  await s.stop();
  const s2 = await startServer('be/server.ts', { BE_DB: db, MOCK_STATE_DIR: path.join(dir, 'state') });
  try {
    const cart = (await call('GET', `${s2.base}/cart`, undefined, t)).body.cart;
    assert.equal(cart.lines[0].qty, 2, 'the cart and the session must survive a restart');
    assert.equal((await reset(s2.base)).status, 200);
    const t2 = await login(s2.base);
    assert.equal((await call('GET', `${s2.base}/cart`, undefined, t2)).body.cart.lines.length, 0);
  } finally { await s2.stop(); }
});

test('a scenario applied before start turns its backend flags on at boot', async () => {
  const dir = tmpdir();
  const state = path.join(dir, 'state');
  const envv = { MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(FIX, 'scenarios-be'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(FIX, 'tools') };
  const ap = control(['scenario', 'apply', 'be-demo'], envv);
  assert.equal(ap.status, 0, ap.stderr);
  const s = await startServer('be/server.ts', { ...envv, BE_DB: path.join(dir, 'be.sqlite') });
  try {
    const f = (await call('GET', `${s.base}/flags`)).body.flags;
    assert.equal(f['BE-stale-price'], true);
    assert.equal(f['MODE-slow-search'], true);
    assert.equal(f['BE-oversell-race'], false);
  } finally { await s.stop(); }
});

test('an OpenAPI file exists and names the main paths', () => {
  const t = fs.readFileSync(path.join(ROOT, 'be/openapi.yaml'), 'utf8');
  assert.match(t, /openapi:\s*3\.1/);
  for (const p of ['/products', '/cart/items', '/cart/campaign', '/categories']) assert.ok(t.includes(p), `openapi.yaml lacks ${p}`);
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
