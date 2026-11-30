// Tests for the TokenMart backend: seed and reset, flags, cart maths with every
// seeded bug on and off, pagination, error category, OTP, persistence.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openDb, resetDb, listCategories, requireProduct, updateProductPrice, productById,
  listProducts, campaignByCode, requestOtp, verifyOtp, listOtps, userByToken, ApiError, ensureCart, cartRow,
} from '../db.ts';
import { flagIds, isOn, getAll, setFlags, loadFromScenario } from '../flags.ts';
import { buildCart, addItem, removeItem, applyCampaign } from '../cart.ts';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'be-test-'));
tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const clearFlags = () => setFlags([], flagIds());
const newUser = (db: DatabaseSync, email = 't@example.test'): number => {
  return userByToken(db, verifyOtp(db, email, requestOtp(db, email)))!.id;
};

test('seed: 32 products across 5 categories, the fixed products, two campaigns', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  assert.equal(listCategories(db).length, 5);
  const n = (db.prepare('SELECT count(*) AS n FROM products').get() as { n: number }).n;
  assert.ok(n >= 30, `expected at least 30 products, got ${n}`);
  const p1 = requireProduct(db, 'p-1001');
  assert.deepEqual([p1.name, p1.category, p1.priceCents, p1.stock, p1.seller], ['Trail Backpack', 'outdoor', 4990, 5, null]);
  const lamp = requireProduct(db, 'p-1003');
  assert.deepEqual([lamp.name, lamp.priceCents], ['Desk Lamp', 1000]);
  assert.equal(JSON.stringify(campaignByCode(db, 'SAVE10')), '{"code":"SAVE10","percent":10,"validUntil":"2099-12-31"}');
  assert.equal(JSON.stringify(campaignByCode(db, 'OLD20')), '{"code":"OLD20","percent":20,"validUntil":"2020-01-01"}');
  db.close();
});

test('resetDb reseeds and clears users, sessions and carts', () => {
  clearFlags();
  const file = path.join(tmp(), 'be.sqlite');
  const db = openDb(file);
  const uid = newUser(db);
  addItem(db, uid, 'p-1003', 2);
  resetDb(db);
  assert.equal((db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT count(*) AS n FROM cart_lines').get() as { n: number }).n, 0);
  assert.ok((db.prepare('SELECT count(*) AS n FROM products').get() as { n: number }).n >= 30);
  assert.ok(campaignByCode(db, 'SAVE10'));
  db.close();
});

test('flags: default off, set on and off, unknown id refused and named', () => {
  clearFlags();
  const all = flagIds();
  assert.ok(all.length >= 9, 'the registry should drive the flag list');
  for (const id of all) assert.equal(isOn(id), false, `${id} should default to false`);
  setFlags(['BE-stale-price', 'MODE-slow-search']);
  assert.equal(isOn('BE-stale-price'), true);
  assert.equal(isOn('MODE-slow-search'), true);
  setFlags([], ['BE-stale-price']);
  assert.equal(isOn('BE-stale-price'), false);
  assert.throws(() => setFlags(['no-such-flag']), (e: ApiError) => e.status === 400 && e.code === 'unknown_flag' && e.extra.id === 'no-such-flag');
  assert.equal(Object.keys(getAll()).length, all.length);
});

test('loadFromScenario: the scenario flags come on, others stay off, unknown ids ignored', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'scenarios', 'mini'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scenarios', 'mini', 'scenario.yaml'),
    'name: mini\ndescription: t\nclock: "2026-03-05T08:00:00Z"\nbackend:\n  modes: [MODE-slow-search]\n  bugs: [BE-stale-price, SOME-web-bug]\n');
  fs.writeFileSync(path.join(dir, 'state.json'), '{"scenario":"mini","clock":"2026-03-05T08:00:00.000Z"}');
  const oldState = process.env.MOCK_STATE_DIR;
  const oldScenarios = process.env.SCENARIOS_DIR;
  process.env.MOCK_STATE_DIR = dir;
  process.env.SCENARIOS_DIR = path.join(dir, 'scenarios');
  try {
    setFlags(['BE-rounding-error']); // a previously set flag must not survive the scenario load
    loadFromScenario();
    assert.equal(isOn('MODE-slow-search'), true);
    assert.equal(isOn('BE-stale-price'), true);
    assert.equal(isOn('BE-rounding-error'), false);
    assert.equal(isOn('BE-oversell-race'), false); // SOME-web-bug is not a backend flag and must be ignored
  } finally {
    process.env.MOCK_STATE_DIR = oldState;
    process.env.SCENARIOS_DIR = oldScenarios;
    clearFlags();
  }
});

test('cart maths: one Desk Lamp, tax 83 on 1000 (half up), total 1083', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  const c = addItem(db, uid, 'p-1003', 1);
  assert.deepEqual(c.lines.map((l) => [l.productId, l.qty, l.unitPriceCents, l.lineCents]), [['p-1003', 1, 1000, 1000]]);
  assert.equal(c.subtotalCents, 1000);
  assert.equal(c.discountCents, 0);
  assert.equal(c.taxCents, 83);
  assert.equal(c.totalCents, 1083);
  db.close();
});

test('cart maths: 10 x Desk Lamp, subtotal 10000, tax 825, total 10825', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  const c = addItem(db, uid, 'p-1003', 10);
  assert.equal(c.subtotalCents, 10000);
  assert.equal(c.taxCents, 825);
  assert.equal(c.totalCents, 10825);
  db.close();
});

test('campaigns: SAVE10 gives 1000 on 10000; tax on 9000 is 743; total 9743', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  addItem(db, uid, 'p-1003', 10);
  const c = applyCampaign(db, uid, 'SAVE10');
  assert.equal(c.campaign, 'SAVE10');
  assert.equal(c.discountCents, 1000);
  assert.equal(c.taxCents, 743);
  assert.equal(c.totalCents, 9743);
  db.close();
});

test('campaigns: OLD20 is expired (400 campaign_expired), NOPE unknown (404 campaign_unknown)', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  addItem(db, uid, 'p-1003', 10);
  assert.throws(() => applyCampaign(db, uid, 'OLD20'), (e: ApiError) => e.status === 400 && e.code === 'campaign_expired');
  assert.throws(() => applyCampaign(db, uid, 'NOPE'), (e: ApiError) => e.status === 404 && e.code === 'campaign_unknown');
  db.close();
});

test('BE-campaign-expired-applied ON: OLD20 gives 2000 on 10000', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  setFlags(['BE-campaign-expired-applied']);
  addItem(db, uid, 'p-1003', 10);
  const c = applyCampaign(db, uid, 'OLD20');
  assert.equal(c.discountCents, 2000);
  db.close();
});

test('BE-campaign-stacks-twice ON: SAVE10 takes 2000 on 10000; OFF takes 1000', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  addItem(db, uid, 'p-1003', 10);
  assert.equal(applyCampaign(db, uid, 'SAVE10').discountCents, 1000);
  setFlags(['BE-campaign-stacks-twice']);
  assert.equal(applyCampaign(db, uid, 'SAVE10').discountCents, 2000);
  db.close();
});

test('BE-rounding-error ON: the tax is floored (82 on 1000); OFF is half up (83)', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  addItem(db, uid, 'p-1003', 1);
  assert.equal(buildCart(db, uid).taxCents, 83);
  setFlags(['BE-rounding-error']);
  const c = buildCart(db, uid);
  assert.equal(c.taxCents, 82);
  assert.equal(c.totalCents, 1082);
  db.close();
});

test('cart rules: invalid qty, quantity_limit before stock, unknown product, insufficient stock', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  for (const bad of [0, -1, 1.5, 'x', undefined]) assert.throws(() => addItem(db, uid, 'p-1003', bad), (e: ApiError) => e.code === 'invalid_quantity');
  assert.throws(() => addItem(db, uid, 'p-9999', 1), (e: ApiError) => e.status === 404 && e.code === 'not_found');
  addItem(db, uid, 'p-1003', 10); // stock is 50, so the 10-unit limit is the binding rule
  assert.throws(() => addItem(db, uid, 'p-1003', 1), (e: ApiError) => e.code === 'quantity_limit');
  addItem(db, uid, 'p-1001', 5); // stock is exactly 5, now the stock is the binding rule
  assert.throws(() => addItem(db, uid, 'p-1001', 1), (e: ApiError) => e.status === 409 && e.code === 'insufficient_stock');
  db.close();
});

test('BE-oversell-race ON: above-stock quantities are accepted; OFF refused', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  addItem(db, uid, 'p-1001', 5); // stock is 5, at the limit
  assert.throws(() => addItem(db, uid, 'p-1001', 1), (e: ApiError) => e.status === 409 && e.code === 'insufficient_stock');
  setFlags(['BE-oversell-race']);
  const c = addItem(db, uid, 'p-1001', 1);
  assert.equal(c.lines[0].qty, 6);
  db.close();
});

test('BE-stale-price ON: the line keeps the first-added price after a price change; OFF uses the current price', () => {
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  for (const on of [false, true]) {
    resetDb(db);
    clearFlags();
    const uid = newUser(db);
    if (on) setFlags(['BE-stale-price']);
    addItem(db, uid, 'p-1003', 1); // added at 1000
    updateProductPrice(db, 'p-1003', 1500);
    const unit = buildCart(db, uid).lines[0].unitPriceCents;
    assert.equal(unit, on ? 1000 : 1500, `flag ${on ? 'ON' : 'OFF'}`);
  }
  db.close();
});

test('BE-pagination-off-by-one ON: page 2 skips the first product of the page', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const all = listProducts(db, { page: 1, pageSize: 100 }, isOn).items.map((p) => p.id);
  const page2 = () => listProducts(db, { page: 2, pageSize: 10 }, isOn).items[0].id;
  assert.equal(page2(), all[10], 'OFF: page 2 starts at the 11th product');
  setFlags(['BE-pagination-off-by-one']);
  assert.equal(page2(), all[11], 'ON: page 2 starts one item late');
  assert.equal(listProducts(db, { page: 1, pageSize: 10 }, isOn).items[0].id, all[0], 'page 1 is correct either way');
  db.close();
});

test('q matches the product name or the category name; a category filter still applies', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  // a category word returns that category's products
  const garden = listProducts(db, { q: 'garden', page: 1, pageSize: 100 }, isOn);
  assert.equal(garden.total, 7);
  assert.ok(garden.items.every((p) => p.category === 'garden'));
  // the category display name is matched case-insensitively, as a substring
  const gardenSub = listProducts(db, { q: 'ARDEN', page: 1, pageSize: 100 }, isOn);
  assert.equal(gardenSub.total, 7);
  // a name word still works
  const lamp = listProducts(db, { q: 'lamp', page: 1, pageSize: 100 }, isOn);
  assert.deepEqual(lamp.items.map((p) => p.id), ['p-1003', 'p-1027']);
  // with both q and category set, only that category's products are returned
  assert.equal(listProducts(db, { category: 'outdoor', q: 'garden', page: 1, pageSize: 100 }, isOn).total, 0);
  const inGarden = listProducts(db, { category: 'garden', q: 'garden', page: 1, pageSize: 100 }, isOn);
  assert.equal(inGarden.total, 7);
  assert.ok(inGarden.items.every((p) => p.category === 'garden'));
  // imported third-party products match through the same category
  db.prepare('INSERT INTO products (id, name, category, priceCents, stock, description, seller) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('s-9001', 'Window Herb Box', 'garden', 999, 5, 'A seller product.', 'Acme');
  assert.equal(listProducts(db, { q: 'garden', page: 1, pageSize: 100 }, isOn).total, 8);
  db.close();
});

test('MODE-error-category ON: garden throws 500 category_unavailable; other categories fine', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  assert.equal(listProducts(db, { category: 'garden', page: 1, pageSize: 10 }, isOn).total > 0, true);
  setFlags(['MODE-error-category']);
  assert.throws(() => listProducts(db, { category: 'garden', page: 1, pageSize: 10 }, isOn), (e: ApiError) => e.status === 500 && e.code === 'category_unavailable');
  assert.ok(listProducts(db, { category: 'outdoor', page: 1, pageSize: 10 }, isOn).items.length > 0);
  db.close();
});

test('persistence: sessions, carts and prices survive a reopen of the database file', () => {
  clearFlags();
  const file = path.join(tmp(), 'be.sqlite');
  const db = openDb(file);
  const uid = newUser(db, 'keep@example.test');
  addItem(db, uid, 'p-1003', 2);
  const token = verifyOtp(db, 'keep@example.test', requestOtp(db, 'keep@example.test'));
  updateProductPrice(db, 'p-1003', 1200);
  db.close();
  const db2 = openDb(file); // reopen: seedIfEmpty must not re-seed
  assert.equal(userByToken(db2, token)!.id, uid, 'the session survives a restart');
  assert.equal(buildCart(db2, uid).lines[0].qty, 2, 'the cart line survives a restart');
  assert.equal(productById(db2, 'p-1003')!.priceCents, 1200, 'the price change survives a restart');
  db2.close();
});

test('otp: wrong code and expired code are refused with 401 invalid_code', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const email = 'o@example.test';
  requestOtp(db, email);
  assert.throws(() => verifyOtp(db, email, '000000'), (e: ApiError) => e.status === 401 && e.code === 'invalid_code');
  const now = Date.now();
  const expired = requestOtp(db, email, now - 10 * 60_000 - 1); // just outside the 10-minute window
  assert.throws(() => verifyOtp(db, email, expired, now), (e: ApiError) => e.status === 401 && e.code === 'invalid_code');
  const valid = requestOtp(db, email, now - 10 * 60_000); // just inside the window
  assert.ok(verifyOtp(db, email, valid, now).length > 5);
  db.close();
});

test('otp: each request gets its own code; a code works once and only for its address', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const refused = (email: string, code: string) =>
    assert.throws(() => verifyOtp(db, email, code), (e: ApiError) => e.status === 401 && e.code === 'invalid_code');
  const [a, b] = ['a@example.test', 'b@example.test'];
  const [a1, b1, a2] = [requestOtp(db, a), requestOtp(db, b), requestOtp(db, a)];
  assert.equal(new Set([a1, b1, a2]).size, 3, 'the codes differ');
  for (const c of [a1, b1, a2]) assert.match(c, /^[1-9]\d{5}$/);
  assert.deepEqual(listOtps(db, a).map((m) => m.code), [a2, a1], 'the newest first, only this address');
  assert.deepEqual(listOtps(db).map((m) => m.code), [a2, b1, a1]);
  refused(b, a1); // sent to another address
  assert.ok(verifyOtp(db, a, a1), 'the refused try did not use it up, and a newer code does not end its 10 minutes');
  refused(a, a1); // used
  assert.ok(verifyOtp(db, a, a2));
  assert.ok(verifyOtp(db, b, b1));
  db.close();
});

test('removeItem: deleting twice is not an error; the campaign stays applied until re-applied', () => {
  clearFlags();
  const db = openDb(path.join(tmp(), 'be.sqlite'));
  const uid = newUser(db);
  addItem(db, uid, 'p-1003', 1);
  applyCampaign(db, uid, 'SAVE10');
  removeItem(db, uid, 'p-1003');
  removeItem(db, uid, 'p-1003'); // no error the second time
  const c = buildCart(db, uid);
  assert.equal(c.lines.length, 0);
  assert.equal(c.campaign, 'SAVE10', 'the campaign stays on the cart record');
  db.close();
});
