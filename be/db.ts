// be/db.ts: SQLite storage for the TokenMart backend: tables, seed, reset and
// small query helpers. All money is integer cents; no floats, no ORM.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resolveFromRoot = (p: string) => (path.isAbsolute(p) ? p : path.join(ROOT, p));
export const dbFile = () => resolveFromRoot(process.env.BE_DB ?? '.mock-state/be.sqlite');

// An API error: HTTP status + machine-readable code (+ extra body keys).
export class ApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, extra: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// --- tables ---

const TABLES = `CREATE TABLE IF NOT EXISTS categories (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, priceCents INTEGER NOT NULL, stock INTEGER NOT NULL, description TEXT NOT NULL DEFAULT '', seller TEXT);
CREATE TABLE IF NOT EXISTS campaigns (code TEXT PRIMARY KEY, percent INTEGER NOT NULL, validUntil TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, userId INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS otp_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, code TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS carts (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL UNIQUE, campaignCode TEXT);
CREATE TABLE IF NOT EXISTS cart_lines (cartId INTEGER NOT NULL, productId TEXT NOT NULL, qty INTEGER NOT NULL, addedPriceCents INTEGER NOT NULL, PRIMARY KEY (cartId, productId));
CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER NOT NULL, status TEXT NOT NULL, totalCents INTEGER NOT NULL, paidCents INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS order_lines (orderId INTEGER NOT NULL, productId TEXT NOT NULL, qty INTEGER NOT NULL, unitPriceCents INTEGER NOT NULL, lineCents INTEGER NOT NULL, PRIMARY KEY (orderId, productId));
CREATE TABLE IF NOT EXISTS webhook_events (eventId TEXT PRIMARY KEY, orderId INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS open_payments (orderId INTEGER PRIMARY KEY, userId INTEGER NOT NULL, reference TEXT NOT NULL, campaignCode TEXT);
CREATE TABLE IF NOT EXISTS seller_products (sellerId TEXT NOT NULL, sku TEXT NOT NULL, productId TEXT NOT NULL, PRIMARY KEY (sellerId, sku));
CREATE TABLE IF NOT EXISTS shipments (orderId INTEGER PRIMARY KEY, trackingCode TEXT, status TEXT, error TEXT);`;

const TABLE_NAMES = ['webhook_events', 'open_payments', 'seller_products', 'shipments', 'order_lines', 'orders', 'cart_lines', 'carts', 'otp_codes', 'sessions', 'users', 'campaigns', 'products', 'categories'];

export function openDb(file = dbFile()): DatabaseSync {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(TABLES);
  seedIfEmpty(db);
  return db;
}

// --- seed ---

const CATEGORIES: [string, string][] = [
  ['outdoor', 'Outdoor'], ['garden', 'Garden'], ['electronics', 'Electronics'], ['kitchen', 'Kitchen'], ['books', 'Books'],
];

// [id, name, category, priceCents, stock, description]; seller stays null in this phase.
const PRODUCTS: [string, string, string, number, number, string][] = [
  ['p-1001', 'Trail Backpack', 'outdoor', 4990, 5, 'Padded backpack with a 40-litre main compartment.'],
  ['p-1002', 'Camp Stove', 'outdoor', 3500, 20, 'Compact gas stove with piezo ignition.'],
  ['p-1003', 'Desk Lamp', 'electronics', 1000, 50, 'Articulated desk lamp with a warm light.'],
  ['p-1004', 'Garden Trowel', 'garden', 1250, 40, 'Stainless trowel with a wooden handle.'],
  ['p-1005', 'Trail Chair', 'outdoor', 2900, 12, 'Folding chair with a cup holder.'],
  ['p-1006', 'Enamel Mug', 'kitchen', 750, 60, 'Classic enamel mug, 350 ml.'],
  ['p-1007', 'Pocket Flashlight', 'electronics', 1600, 30, 'Aluminium torch with three modes.'],
  ['p-1008', 'Watering Can', 'garden', 1900, 15, 'Two-litre can with a long spout.'],
  ['p-1009', 'Chef Knife', 'kitchen', 4500, 10, 'Twenty-centimetre blade with a wooden grip.'],
  ['p-1010', 'Field Notebook', 'books', 900, 100, 'Waterproof notebook with grid pages.'],
  ['p-1011', 'Rain Jacket', 'outdoor', 8900, 8, 'Lightweight jacket with taped seams.'],
  ['p-1012', 'Plant Pots (Set of 3)', 'garden', 2200, 25, 'Terracotta pots with drainage trays.'],
  ['p-1013', 'Camping Table', 'outdoor', 6700, 6, 'Roll-up table with aluminium legs.'],
  ['p-1014', 'Extension Cord', 'electronics', 1300, 45, 'Five-metre cord with four sockets.'],
  ['p-1015', 'Cookbook: Slow Meals', 'books', 2400, 35, 'Eighty slow-cooked recipes.'],
  ['p-1016', 'Herb Scissors', 'garden', 1100, 0, 'Five-blade scissors for chopping herbs.'],
  ['p-1017', 'Sleeping Bag', 'outdoor', 12000, 4, 'Three-season bag rated to -5 C.'],
  ['p-1018', 'Wireless Speaker', 'electronics', 5500, 18, 'Splash-proof speaker with twelve hours of play.'],
  ['p-1019', 'Mixing Bowl Set', 'kitchen', 3100, 22, 'Three nesting bowls in soft colours.'],
  ['p-1020', 'Garden Hose', 'garden', 2800, 0, 'Ten-metre hose with a spray gun.'],
  ['p-1021', 'Map Atlas', 'books', 3600, 14, 'Road atlas with laminated pages.'],
  ['p-1022', 'Thermos Flask', 'kitchen', 2200, 33, 'Keeps drinks hot for twelve hours.'],
  ['p-1023', 'Desk Fan', 'electronics', 4100, 16, 'Quiet fan with three speeds.'],
  ['p-1024', 'Cookbook: Campus Cooking', 'books', 1800, 28, 'Fast recipes for small kitchens.'],
  ['p-1025', 'Pruning Shears', 'garden', 2600, 11, 'Bypass shears with a safety lock.'],
  ['p-1026', 'Cutting Board', 'kitchen', 1700, 40, 'Bamboo board with a juice groove.'],
  ['p-1027', 'Headlamp', 'electronics', 2100, 26, 'Lightweight headlamp with a red mode.'],
  ['p-1028', 'Novel: The Quiet Harbor', 'books', 1500, 50, 'A slow story about a coastal town.'],
  ['p-1029', 'Tent (2-Person)', 'outdoor', 19900, 3, 'Dome tent with a vestibule.'],
  ['p-1030', 'Spice Rack', 'kitchen', 3900, 9, 'Wall rack with twelve glass jars.'],
  ['p-1031', 'Solar Lantern', 'garden', 3400, 7, 'Charges by day, glows all evening.'],
  ['p-1032', 'Study Planner', 'books', 1200, 75, 'Undated planner with weekly grids.'],
];

const CAMPAIGNS: [string, number, string][] = [
  ['SAVE10', 10, '2099-12-31'], // valid
  ['SAVE25', 25, '2099-12-31'], // valid
  ['OLD20', 20, '2020-01-01'], // expired by design
];

export function seed(db: DatabaseSync): void {
  const cat = db.prepare('INSERT INTO categories (id, name) VALUES (?, ?)');
  for (const [id, name] of CATEGORIES) cat.run(id, name);
  const prod = db.prepare('INSERT INTO products (id, name, category, priceCents, stock, description, seller) VALUES (?, ?, ?, ?, ?, ?, NULL)');
  for (const [id, name, category, priceCents, stock, description] of PRODUCTS) prod.run(id, name, category, priceCents, stock, description);
  const camp = db.prepare('INSERT INTO campaigns (code, percent, validUntil) VALUES (?, ?, ?)');
  for (const [code, percent, validUntil] of CAMPAIGNS) camp.run(code, percent, validUntil);
}

export function seedIfEmpty(db: DatabaseSync): void {
  const n = (db.prepare('SELECT count(*) AS n FROM products').get() as { n: number }).n;
  if (n === 0) seed(db);
}

// Drop everything, re-create, re-seed. Sessions and carts are cleared with the tables.
export function resetDb(db: DatabaseSync): void {
  for (const t of TABLE_NAMES) db.exec(`DROP TABLE IF EXISTS ${t}`);
  db.exec(TABLES);
  seed(db);
}

// --- categories and products ---

export const listCategories = (db: DatabaseSync) =>
  (db.prepare('SELECT id, name FROM categories ORDER BY id ASC').all() as { id: string; name: string }[]);

export type ProductRow = {
  id: string; name: string; category: string; priceCents: number; stock: number; description: string; seller: string | null;
};

export const productById = (db: DatabaseSync, id: string): ProductRow | undefined =>
  db.prepare('SELECT id, name, category, priceCents, stock, description, seller FROM products WHERE id = ?').get(id) as ProductRow | undefined;

export function requireProduct(db: DatabaseSync, id: string): ProductRow {
  const p = productById(db, id);
  if (!p) throw new ApiError(404, 'not_found');
  return p;
}

export function updateProductPrice(db: DatabaseSync, id: string, priceCents: number): void {
  requireProduct(db, id);
  db.prepare('UPDATE products SET priceCents = ? WHERE id = ?').run(priceCents, id);
}

export type ProductFilters = {
  category?: string; q?: string; inStockOnly?: boolean;
  minPriceCents?: number; maxPriceCents?: number; page: number; pageSize: number;
};

export function listProducts(db: DatabaseSync, f: ProductFilters, isOn: (id: string) => boolean) {
  if (f.category === 'garden' && isOn('MODE-error-category')) {
    // SEEDED MODE MODE-error-category: the garden category answers 500 for every request
    throw new ApiError(500, 'category_unavailable');
  }
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.category) { where.push('category = ?'); params.push(f.category); }
  if (f.q) {
    // LIKE is case-insensitive for ASCII. PRD 2.2: q matches the product name
    // or the display name of the product's category.
    where.push("(name LIKE '%' || ? || '%' OR EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category AND c.name LIKE '%' || ? || '%'))");
    params.push(f.q, f.q);
  }
  if (f.inStockOnly) where.push('stock > 0');
  if (f.minPriceCents !== undefined) { where.push('priceCents >= ?'); params.push(f.minPriceCents); }
  if (f.maxPriceCents !== undefined) { where.push('priceCents <= ?'); params.push(f.maxPriceCents); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT count(*) AS n FROM products ${whereSql}`).get(...params) as { n: number }).n;
  let offset = (f.page - 1) * f.pageSize;
  if (isOn('BE-pagination-off-by-one') && f.page >= 2) {
    // SEEDED BUG BE-pagination-off-by-one: page 2 and later start one item too late
    offset += 1;
  }
  const items = db
    .prepare(`SELECT id, name, category, priceCents, stock, description, seller FROM products ${whereSql} ORDER BY id ASC LIMIT ? OFFSET ?`)
    .all(...params, f.pageSize, offset) as ProductRow[];
  return { items, total, page: f.page, pageSize: f.pageSize };
}

// --- campaigns ---

export const campaignByCode = (db: DatabaseSync, code: string) =>
  db.prepare('SELECT code, percent, validUntil FROM campaigns WHERE code = ?').get(code) as { code: string; percent: number; validUntil: string } | undefined;

// --- users, sessions, one-time codes ---

export const userByEmail = (db: DatabaseSync, email: string) =>
  db.prepare('SELECT id, email FROM users WHERE email = ?').get(email) as { id: number; email: string } | undefined;

export function createUser(db: DatabaseSync, email: string): { id: number; email: string } {
  db.prepare('INSERT INTO users (email) VALUES (?)').run(email);
  return userByEmail(db, email)!;
}

export function createSession(db: DatabaseSync, userId: number): string {
  const token = crypto.randomBytes(24).toString('hex'); // a random string, stored in the database
  db.prepare('INSERT INTO sessions (token, userId) VALUES (?, ?)').run(token, userId);
  return token;
}

export const userByToken = (db: DatabaseSync, token: string) =>
  db.prepare('SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.userId WHERE s.token = ?').get(token) as { id: number; email: string } | undefined;

export const OTP_TTL_MS = 10 * 60_000; // PRD section 1.2: a one-time code is valid for 10 minutes

// Every request gets its own code, different from every other code since the
// last reset. No code starts with 0, so 000000 is always a wrong one. An older
// code keeps its own 10 minutes.
export function requestOtp(db: DatabaseSync, email: string, atMs = Date.now()): string {
  let code: string;
  do code = String(crypto.randomInt(100_000, 1_000_000));
  while (db.prepare('SELECT 1 FROM otp_codes WHERE code = ?').get(code));
  db.prepare('INSERT INTO otp_codes (email, code, at) VALUES (?, ?, ?)').run(email, code, atMs);
  return code;
}

// The test environment sends no e-mail: the test mailbox lists the codes, the newest first.
export const listOtps = (db: DatabaseSync, email?: string) =>
  (email === undefined
    ? db.prepare('SELECT email, code, at FROM otp_codes ORDER BY id DESC LIMIT 20').all()
    : db.prepare('SELECT email, code, at FROM otp_codes WHERE email = ? ORDER BY id DESC').all(email)) as { email: string; code: string; at: number }[];

export function verifyOtp(db: DatabaseSync, email: unknown, code: unknown, nowMs = Date.now()): string {
  if (typeof email !== 'string' || typeof code !== 'string') throw new ApiError(401, 'invalid_code');
  const row = db.prepare('SELECT id, at FROM otp_codes WHERE email = ? AND code = ? AND used = 0').get(email, code) as { id: number; at: number } | undefined;
  if (!row || nowMs - row.at > OTP_TTL_MS) throw new ApiError(401, 'invalid_code');
  db.prepare('UPDATE otp_codes SET used = 1 WHERE id = ?').run(row.id); // PRD section 1.1: a code works only once
  const user = userByEmail(db, email) ?? createUser(db, email); // the first verify creates the user
  return createSession(db, user.id);
}

// --- carts ---

export function ensureCart(db: DatabaseSync, userId: number): number {
  db.prepare('INSERT OR IGNORE INTO carts (userId) VALUES (?)').run(userId);
  return (db.prepare('SELECT id FROM carts WHERE userId = ?').get(userId) as { id: number }).id;
}

export const cartRow = (db: DatabaseSync, cartId: number) =>
  db.prepare('SELECT id, userId, campaignCode FROM carts WHERE id = ?').get(cartId) as { id: number; userId: number; campaignCode: string | null };
