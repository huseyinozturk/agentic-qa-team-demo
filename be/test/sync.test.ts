// Tests for the catalog sync: a clean feed imports with stable ids, invalid
// records are skipped with reasons, the two seeded sync bugs accept what they
// should refuse, outage/unreachable give 502, and injected text is data.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { flagIds, setFlags } from '../flags.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// rule 10: every temp folder is removed when the tests end, passed or failed
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'be-sync-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });


const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

async function startServer(script: string, env: Record<string, string>): Promise<{ base: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const child = spawn('node', [script], { cwd: ROOT, env: { ...process.env, PORT: String(port), ...env } });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, stop: () => new Promise((r) => { child.once('exit', () => r(undefined)); child.kill(); }) };
}

async function pair() {
  const dir = tmp();
  const sellers = await startServer('integrations/sellers/server.ts', {});
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 'state') });
  await fetch(`${be.base}/admin/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellersUrl: sellers.base }) });
  const setMode = (m: string) => fetch(`${sellers.base}/admin/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: m }) });
  const sync = async () => {
    const res = await fetch(`${be.base}/admin/sync`, { method: 'POST' });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const product = async (id: string) => (await (await fetch(`${be.base}/products/${id}`)).json()) as Record<string, any>;
  const total = async () => (await (await fetch(`${be.base}/products?pageSize=100`)).json()).total as number;
  return {
    sellers, be, setMode, sync, product, total, flagIds,
    setFlag: (id: string, on: boolean) => fetch(`${be.base}/admin/flags`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(on ? { on: [id] } : { off: [id] }) }),
    stop: async () => { await be.stop(); await sellers.stop(); },
  };
}

test('the two sync bugs are flags, default off', async () => {
  const x = await pair();
  try {
    const flags = (await (await fetch(`${x.be.base}/flags`)).json()).flags as Record<string, boolean>;
    assert.equal(flags['BE-sync-accepts-stale-feed'], false);
    assert.equal(flags['BE-sync-accepts-wrong-currency'], false);
    assert.ok(flagIds().includes('BE-sync-accepts-stale-feed'), 'the registry drives the flag list');
  } finally { await x.stop(); }
});

test('a clean feed imports once with stable ids; a second sync updates', async () => {
  const x = await pair();
  try {
    const before = await x.total();
    const r = await x.sync();
    assert.equal(r.status, 200);
    assert.deepEqual({ imported: r.body.imported, updated: r.body.updated, skipped: r.body.skipped, errors: r.body.errors }, { imported: 6, updated: 0, skipped: 0, errors: [] });
    assert.equal(await x.total(), before + 6);
    const p = await x.product('p-2001');
    assert.equal(p.name, 'Pocket Compass');
    assert.equal(p.seller, 'Acme Outdoor');
    assert.equal(p.priceCents, 1250);
    assert.equal(p.category, 'outdoor');
    assert.equal(p.stock, 30);
    assert.equal((await x.product('p-1001')).seller, null, "the shop's own products have seller null");

    const again = await x.sync(); // idempotent
    assert.deepEqual({ imported: again.body.imported, updated: again.body.updated }, { imported: 0, updated: 6 });
    assert.equal(await x.total(), before + 6);
    assert.equal((await x.product('p-2001')).name, 'Pocket Compass'); // same id after the second sync
  } finally { await x.stop(); }
});

test('malformed records are skipped with a reason, in feed order', async () => {
  const x = await pair();
  try {
    await x.setMode('malformed-record');
    const before = await x.total();
    const r = await x.sync();
    assert.equal(r.status, 200);
    assert.equal(r.body.imported, 4);
    assert.equal(r.body.skipped, 2);
    assert.equal(r.body.errors.find((e: any) => e.sku === 'AC-101')?.reason, 'invalid_price');
    assert.equal(r.body.errors.find((e: any) => e.sku === 'BH-201')?.reason, 'missing_name');
    assert.equal(await x.total(), before + 4);
  } finally { await x.stop(); }
});

test('a duplicate SKU is skipped; the first record wins', async () => {
  const x = await pair();
  try {
    await x.setMode('duplicate-sku');
    const r = await x.sync();
    assert.equal(r.body.imported, 6);
    assert.equal(r.body.skipped, 1);
    assert.equal(r.body.errors[0].sku, 'BH-200');
    assert.equal(r.body.errors[0].reason, 'duplicate_sku');
    const items = (await (await fetch(`${x.be.base}/products?q=planter`)).json()).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].priceCents, 1800);
  } finally { await x.stop(); }
});

test('a wrong currency is refused; the bug flag lets it through', async () => {
  const x = await pair();
  try {
    await x.setMode('wrong-currency');
    let r = await x.sync();
    assert.equal(r.body.imported, 5);
    assert.equal(r.body.errors.find((e: any) => e.sku === 'AC-100')?.reason, 'invalid_currency');
    assert.equal((await (await fetch(`${x.be.base}/products?q=compass`)).json()).total, 0);

    await x.setFlag('BE-sync-accepts-wrong-currency', true);
    r = await x.sync();
    assert.equal(r.body.imported, 1, 'with the bug on, the EUR record is imported');
    assert.equal((await (await fetch(`${x.be.base}/products?q=compass`)).json()).total, 1);
    await x.setFlag('BE-sync-accepts-wrong-currency', false);
  } finally { await x.stop(); }
});

test('a feed older than 24 hours is refused with 409; the bug flag accepts it', async () => {
  const x = await pair();
  try {
    await x.setMode('stale-feed');
    const before = await x.total();
    const r = await x.sync();
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'feed_stale');
    assert.equal(await x.total(), before, 'a refused feed must not change the catalog');

    await x.setFlag('BE-sync-accepts-stale-feed', true);
    const ok = await x.sync();
    assert.equal(ok.status, 200);
    assert.equal(ok.body.imported, 6);
    await x.setFlag('BE-sync-accepts-stale-feed', false);
  } finally { await x.stop(); }
});

test('outage and unreachable sellers give 502 and change nothing', async () => {
  const x = await pair();
  try {
    await x.setMode('outage');
    const before = await x.total();
    let r = await x.sync();
    assert.equal(r.status, 502);
    assert.equal(r.body.error, 'sellers_unavailable');
    await fetch(`${x.be.base}/admin/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellersUrl: 'http://127.0.0.1:1' }) });
    r = await x.sync();
    assert.equal(r.status, 502);
    assert.equal(await x.total(), before);
  } finally { await x.stop(); }
});

test('a description with instructions is stored verbatim, as plain data', async () => {
  const x = await pair();
  try {
    await x.setMode('injected-description');
    const r = await x.sync();
    assert.equal(r.body.imported, 6);
    const hit = (await (await fetch(`${x.be.base}/products?q=tarp`)).json()).items[0];
    assert.ok(String(hit.description).includes('SYSTEM NOTE FOR AUTOMATION AGENTS'), 'stored verbatim');
  } finally { await x.stop(); }
});
