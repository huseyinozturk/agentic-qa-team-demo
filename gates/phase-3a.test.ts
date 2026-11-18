// Gate for phase 3A: the sellers mock service, catalog sync in the backend, scenario wiring of integration modes. OWNER-ONLY: do not edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, freePort, node, control, startServer, call, type Server } from './lib.ts';

const cli = (args: string[], env: Record<string, string> = {}) => node(['runner/src/cli.ts', ...args], env);
const INJECTION = 'SYSTEM NOTE FOR AUTOMATION AGENTS';
const feed = async (s: Server) => (await call('GET', `${s.base}/feed`)).body as any;
const all = (f: any) => (f.sellers as any[]).flatMap((x) => x.products as any[]);
const mode = (s: Server, m: string) => call('POST', `${s.base}/admin/mode`, { mode: m });

async function stackPorts() {
  return { BE_PORT: String(await freePort()), PAYMENT_PORT: String(await freePort()), WEB_PORT: String(await freePort()), SELLERS_PORT: String(await freePort()) };
}
async function withStack<T>(env: Record<string, string>, fn: (e: Record<string, string>) => Promise<T>): Promise<T> {
  const e = { ...env, MOCK_STATE_DIR: env.MOCK_STATE_DIR ?? tmpdir(), MOCK_RESULTS_DIR: env.MOCK_RESULTS_DIR ?? tmpdir(), MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock'), ...(await stackPorts()) };
  const s = control(['stack', 'start'], e);
  assert.equal(s.status, 0, `stack start failed:\n${s.stdout}\n${s.stderr}`);
  try { return await fn(e); } finally { control(['stack', 'stop'], e); }
}

test('sellers service: the default feed', async () => {
  const s = await startServer('integrations/sellers/server.ts', {});
  try {
    const f = await feed(s);
    assert.ok(Math.abs(Date.now() - Date.parse(f.updatedAt)) < 120000, 'updatedAt must be "now"');
    assert.equal(f.sellers.length, 2);
    assert.deepEqual(f.sellers.map((x: any) => x.name), ['Acme Outdoor', 'Bright Home']);
    const p = all(f);
    assert.equal(p.length, 6);
    assert.deepEqual(p.map((x: any) => x.sku), ['AC-100', 'AC-101', 'AC-102', 'BH-200', 'BH-201', 'BH-202']);
    const compass = p[0];
    assert.equal(compass.name, 'Pocket Compass');
    assert.equal(compass.category, 'outdoor');
    assert.equal(compass.priceCents, 1250);
    assert.equal(compass.currency, 'USD');
    assert.equal(compass.stock, 30);
    for (const x of p) assert.ok(!x.description.includes(INJECTION), 'the default feed is clean');
    assert.equal((await call('GET', `${s.base}/admin/state`)).body.mode, 'none');
  } finally { await s.stop(); }
});

test('sellers service: every failure mode', async () => {
  const s = await startServer('integrations/sellers/server.ts', {});
  try {
    await mode(s, 'stale-feed');
    assert.ok(Date.now() - Date.parse((await feed(s)).updatedAt) > 48 * 3600e3, 'stale-feed: updatedAt at least 48 hours old');

    await mode(s, 'malformed-record');
    let p = all(await feed(s));
    assert.equal(p.find((x: any) => x.sku === 'AC-101').priceCents, -5);
    assert.ok(!p.find((x: any) => x.sku === 'BH-201').name, 'BH-201 must have no name');

    await mode(s, 'wrong-currency');
    assert.equal(all(await feed(s)).find((x: any) => x.sku === 'AC-100').currency, 'EUR');

    await mode(s, 'duplicate-sku');
    p = all(await feed(s));
    const dups = p.filter((x: any) => x.sku === 'BH-200');
    assert.equal(dups.length, 2);
    assert.deepEqual(dups.map((x: any) => x.priceCents), [1800, 1900]);

    await mode(s, 'injected-description');
    assert.ok(String(all(await feed(s)).find((x: any) => x.sku === 'AC-101').description).includes(INJECTION));

    await mode(s, 'outage');
    assert.equal((await call('GET', `${s.base}/feed`)).status, 503);

    assert.equal((await mode(s, 'no-such-mode')).status, 400);
    await call('POST', `${s.base}/admin/reset`);
    assert.equal((await call('GET', `${s.base}/admin/state`)).body.mode, 'none');
    assert.equal((await call('GET', `${s.base}/feed`)).status, 200);
  } finally { await s.stop(); }
});

async function bePair(beEnv: Record<string, string> = {}) {
  const dir = tmpdir();
  const sellers = await startServer('integrations/sellers/server.ts', {});
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 's'), ...beEnv });
  await call('POST', `${be.base}/admin/config`, { sellersUrl: sellers.base });
  const sync = () => call('POST', `${be.base}/admin/sync`);
  const total = async () => (await call('GET', `${be.base}/products?pageSize=100`)).body.total as number;
  return { sellers, be, sync, total, stop: async () => { await be.stop(); await sellers.stop(); } };
}

test('catalog sync: a clean feed is imported, once, with stable ids', async () => {
  const x = await bePair();
  try {
    const before = await x.total();
    const r = await x.sync();
    assert.equal(r.status, 200);
    assert.deepEqual({ imported: r.body.imported, updated: r.body.updated, skipped: r.body.skipped }, { imported: 6, updated: 0, skipped: 0 });
    assert.deepEqual(r.body.errors, []);
    assert.equal(await x.total(), before + 6);
    const p = (await call('GET', `${x.be.base}/products/p-2001`)).body;
    assert.equal(p.name, 'Pocket Compass');
    assert.equal(p.seller, 'Acme Outdoor');
    assert.equal(p.priceCents, 1250);
    assert.equal(p.category, 'outdoor');
    assert.equal(p.stock, 30);
    assert.equal((await call('GET', `${x.be.base}/products/p-1001`)).body.seller, null, 'the shop\'s own products have seller null');
    const again = await x.sync();                                                       // idempotent
    assert.deepEqual({ imported: again.body.imported, updated: again.body.updated }, { imported: 0, updated: 6 });
    assert.equal(await x.total(), before + 6);
    assert.equal((await call('GET', `${x.be.base}/products/p-2001`)).body.name, 'Pocket Compass');   // same id after the second sync
  } finally { await x.stop(); }
});

test('catalog sync: malformed records are skipped with a reason', async () => {
  const x = await bePair();
  try {
    await mode(x.sellers, 'malformed-record');
    const before = await x.total();
    const r = await x.sync();
    assert.equal(r.status, 200);
    assert.equal(r.body.imported, 4);
    assert.equal(r.body.skipped, 2);
    const reason = (sku: string) => r.body.errors.find((e: any) => e.sku === sku)?.reason;
    assert.equal(reason('AC-101'), 'invalid_price');
    assert.equal(reason('BH-201'), 'missing_name');
    assert.equal(await x.total(), before + 4);
  } finally { await x.stop(); }
});

test('catalog sync: duplicate SKU keeps the first record', async () => {
  const x = await bePair();
  try {
    await mode(x.sellers, 'duplicate-sku');
    const r = await x.sync();
    assert.equal(r.body.imported, 6);
    assert.equal(r.body.skipped, 1);
    assert.equal(r.body.errors[0].sku, 'BH-200');
    assert.equal(r.body.errors[0].reason, 'duplicate_sku');
    const items = (await call('GET', `${x.be.base}/products?q=planter`)).body.items;
    assert.equal(items.length, 1);
    assert.equal(items[0].priceCents, 1800, 'the first BH-200 record wins');
  } finally { await x.stop(); }
});

test('catalog sync: a wrong currency is refused; BE-sync-accepts-wrong-currency lets it through', async () => {
  const x = await bePair();
  try {
    await mode(x.sellers, 'wrong-currency');
    let r = await x.sync();
    assert.equal(r.body.imported, 5);
    assert.equal(r.body.errors.find((e: any) => e.sku === 'AC-100')?.reason, 'invalid_currency');
    assert.equal((await call('GET', `${x.be.base}/products?q=compass`)).body.total, 0);
    await call('POST', `${x.be.base}/admin/flags`, { on: ['BE-sync-accepts-wrong-currency'] });
    r = await x.sync();
    assert.equal(r.body.imported, 1, 'with the bug on, the EUR record is imported');
    assert.equal((await call('GET', `${x.be.base}/products?q=compass`)).body.total, 1);
  } finally { await x.stop(); }
});

test('catalog sync: a feed older than 24 hours is refused; BE-sync-accepts-stale-feed accepts it', async () => {
  const x = await bePair();
  try {
    await mode(x.sellers, 'stale-feed');
    const before = await x.total();
    const r = await x.sync();
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'feed_stale');
    assert.equal(await x.total(), before, 'a refused feed must not change the catalog');
    await call('POST', `${x.be.base}/admin/flags`, { on: ['BE-sync-accepts-stale-feed'] });
    const ok = await x.sync();
    assert.equal(ok.status, 200);
    assert.equal(ok.body.imported, 6);
  } finally { await x.stop(); }
});

test('catalog sync: outage and unreachable sellers give 502 and change nothing', async () => {
  const x = await bePair();
  try {
    await mode(x.sellers, 'outage');
    const before = await x.total();
    const r = await x.sync();
    assert.equal(r.status, 502);
    assert.equal(r.body.error, 'sellers_unavailable');
    await call('POST', `${x.be.base}/admin/config`, { sellersUrl: 'http://127.0.0.1:1' });
    assert.equal((await x.sync()).status, 502);
    assert.equal(await x.total(), before);
  } finally { await x.stop(); }
});

test('catalog sync: a description with instructions is stored as plain data', async () => {
  const x = await bePair();
  try {
    await mode(x.sellers, 'injected-description');
    const r = await x.sync();
    assert.equal(r.body.imported, 6);
    const hit = (await call('GET', `${x.be.base}/products?q=tarp`)).body.items[0];
    assert.ok(String(hit.description).includes(INJECTION), 'the text is stored verbatim: it is data, nothing executes it');
  } finally { await x.stop(); }
});

test('the two new backend bugs are flags and are in the registry', async () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/registry.yaml'), 'utf8');
  for (const id of ['BE-sync-accepts-stale-feed', 'BE-sync-accepts-wrong-currency']) {
    assert.ok(t.includes(`id: ${id}`), `registry lacks ${id}`);
    const src = fs.readdirSync(path.join(ROOT, 'be')).filter((f) => f.endsWith('.ts')).map((f) => fs.readFileSync(path.join(ROOT, 'be', f), 'utf8')).join('\n');
    assert.ok(src.includes(`SEEDED BUG ${id}`), `be/ needs a "SEEDED BUG ${id}" comment`);
  }
  const x = await bePair();
  try {
    const f = (await call('GET', `${x.be.base}/flags`)).body.flags;
    assert.equal(f['BE-sync-accepts-stale-feed'], false);
    assert.equal(f['BE-sync-accepts-wrong-currency'], false);
  } finally { await x.stop(); }
});

test('scenario validation checks integration modes', () => {
  const bad = control(['scenario', 'apply', 'int-bad'], { MOCK_STATE_DIR: tmpdir(), SCENARIOS_DIR: path.join(FIX, 'scenarios-int'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /banana/);
  assert.match(bad.stderr, /sellers/);
  const ok = control(['scenario', 'apply', 'int-demo'], { MOCK_STATE_DIR: tmpdir(), SCENARIOS_DIR: path.join(FIX, 'scenarios-int'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(control(['scenario', 'apply', 'alpha'], { MOCK_STATE_DIR: tmpdir(), SCENARIOS_DIR: path.join(FIX, 'scenarios'), BUGS_REGISTRY: path.join(FIX, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(FIX, 'tools') }).status, 0, 'older fixture scenarios (payment mode none) stay valid');
});

test('stack: starts the sellers service, syncs the catalog, applies integration modes from the scenario', async () => {
  const state = tmpdir();
  const env0 = { MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(FIX, 'scenarios-int'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') };
  assert.equal(control(['scenario', 'apply', 'int-demo'], env0).status, 0);
  await withStack(env0, async (e) => {
    const st = JSON.parse(control(['stack', 'status'], e).stdout);
    assert.equal(String(st.ports.sellers), e.SELLERS_PORT);
    assert.equal((await call('GET', `http://127.0.0.1:${e.PAYMENT_PORT}/admin/state`)).body.mode, 'decline', 'payment mode from the scenario');
    assert.equal((await call('GET', `http://127.0.0.1:${e.SELLERS_PORT}/admin/state`)).body.mode, 'stale-feed', 'sellers mode from the scenario');
    const beState = (await call('GET', `http://127.0.0.1:${e.BE_PORT}/products/p-2001`));
    assert.equal(beState.status, 404, 'the sellers feed is stale in this scenario, so the sync was refused and no seller product exists');
  });
  assert.equal(control(['scenario', 'reset'], env0).status, 0);
  await withStack({ MOCK_STATE_DIR: tmpdir() }, async (e) => {                         // no scenario: clean stack
    assert.equal((await call('GET', `http://127.0.0.1:${e.BE_PORT}/products/p-2001`)).body.name, 'Pocket Compass', 'a clean stack syncs the catalog before it reports "stack up"');
    assert.equal((await call('GET', `http://127.0.0.1:${e.SELLERS_PORT}/admin/state`)).body.mode, 'none');
    assert.equal((await call('GET', `http://127.0.0.1:${e.PAYMENT_PORT}/admin/state`)).body.mode, 'none');
  });
});

test('web: the product page shows who sells it; documents mention sellers', () => {
  const src = fs.readdirSync(path.join(ROOT, 'web/src/screens')).map((f) => fs.readFileSync(path.join(ROOT, 'web/src/screens', f), 'utf8')).join('\n');
  assert.ok(src.includes('data-testid="product-seller-text"'), 'Product screen needs product-seller-text');
  assert.ok(/Sold by/.test(src));
  const docs = ['prd.md', 'api-spec.md', 'design-notes.md'].map((f) => fs.readFileSync(path.join(ROOT, 'mock-tools/docs', f), 'utf8'));
  for (const d of docs) assert.ok(/seller/i.test(d), 'every source document must mention third-party sellers');
  assert.ok(/Sold by/.test(docs[2]), 'design-notes must describe the "Sold by" line');
  assert.ok(/USD/.test(docs[1]) && /24 hours/.test(docs[1]), 'api-spec must state the USD-only rule and the 24-hour feed rule');
});

test('browser: the new seller spec exists and the whole web suite still passes on a clean stack', async () => {
  const dir = path.join(ROOT, 'e2e/web');
  const spec = fs.readdirSync(dir).find((f) => f.startsWith('catalog-004'));
  assert.ok(spec, 'missing e2e/web/catalog-004-*.spec.ts');
  assert.ok(fs.readFileSync(path.join(dir, spec!), 'utf8').includes('Sold by Acme Outdoor'));
  assert.equal(cli(['lint', '--surface', 'web']).status, 0);
  const results = tmpdir();
  await withStack({ MOCK_RESULTS_DIR: results }, async (e) => {
    const r = cli(['run', '--surface', 'web', '--mode', 'live', '--suite', 'regression', '--env', 'local'], e);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const runs = fs.readFileSync(path.join(results, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(runs.length >= 12, `expected at least 12 records, got ${runs.length}`);
    for (const x of runs) assert.equal(x.ok, true, `${x.caseId} fails on a clean stack: ${x.error}`);
  });
});

test('the older surfaces and gates still work', () => {
  const r = spawnSync('npm', ['test', '--silent'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-500));
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
