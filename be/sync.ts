// be/sync.ts: the catalog sync - imports third-party seller feeds into the
// products table. Records are validated in a fixed order, invalid ones are
// skipped with a reason, and the (seller id, sku) -> product id mapping makes
// a later sync update instead of duplicating. Descriptions are stored verbatim:
// they are data from outside, and nothing in the system executes them.
import type { DatabaseSync } from 'node:sqlite';
import { ApiError, listCategories } from './db.ts';
import { isOn } from './flags.ts';

export type SyncConfig = { sellersUrl: string };

type FeedProduct = {
  sku?: unknown;
  name?: unknown;
  category?: unknown;
  priceCents?: unknown;
  currency?: unknown;
  stock?: unknown;
  description?: unknown;
};
type FeedSeller = { id?: unknown; name?: unknown; products?: FeedProduct[] };
type Feed = { updatedAt?: unknown; sellers?: FeedSeller[] };

export type SyncResult = {
  imported: number;
  updated: number;
  skipped: number;
  errors: { seller: string; sku: string; reason: string }[];
};

export async function syncCatalog(db: DatabaseSync, cfg: SyncConfig): Promise<SyncResult> {
  // 1. fetch the feed with a 3-second timeout
  let feed: Feed;
  try {
    const res = await fetch(`${cfg.sellersUrl}/feed`, { signal: AbortSignal.timeout(3000) });
    if (res.status !== 200) throw new ApiError(502, 'sellers_unavailable'); // outage or error: catalog unchanged
    feed = (await res.json()) as Feed;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(502, 'sellers_unavailable'); // unreachable service
  }

  // 2. stale feed
  const updatedAt = typeof feed.updatedAt === 'string' ? Date.parse(feed.updatedAt) : NaN;
  const stale = Number.isNaN(updatedAt) ? true : Date.now() - updatedAt > 24 * 3600e3;
  if (stale && !isOn('BE-sync-accepts-stale-feed')) {
    // correct: a feed older than 24 hours is refused
    throw new ApiError(409, 'feed_stale'); // SEEDED BUG BE-sync-accepts-stale-feed: when ON this check is skipped, so a stale feed is imported
  }

  // 3. validate every record, in feed order; reasons checked in this order
  const categories = new Set(listCategories(db).map((c) => c.id));
  const nextSuffix = 2001 + (db.prepare('SELECT count(*) AS n FROM seller_products').get() as { n: number }).n;
  const seen = new Set<string>();
  const errors: SyncResult['errors'] = [];
  let imported = 0;
  let updated = 0;
  let nextId = nextSuffix;

  for (const s of feed.sellers ?? []) {
    const sellerId = typeof s.id === 'string' ? s.id : '';
    const sellerName = typeof s.name === 'string' ? s.name : '';
    for (const rec of s.products ?? []) {
      const sku = typeof rec.sku === 'string' ? rec.sku : '';
      const seenKey = `${sellerId}|${sku}`;
      let reason: string | null = null;
      if (typeof rec.name !== 'string' || rec.name === '') reason = 'missing_name';
      else if (!Number.isInteger(rec.priceCents) || (rec.priceCents as number) < 0) reason = 'invalid_price';
      else if (!Number.isInteger(rec.stock) || (rec.stock as number) < 0) reason = 'invalid_stock';
      else if (!isOn('BE-sync-accepts-wrong-currency') && rec.currency !== 'USD') {
        // correct: only USD records are imported
        reason = 'invalid_currency'; // SEEDED BUG BE-sync-accepts-wrong-currency: when ON this check is skipped, so a non-USD record is imported
      } else if (typeof rec.category !== 'string' || !categories.has(rec.category)) reason = 'unknown_category';
      else if (seen.has(seenKey)) reason = 'duplicate_sku'; // the first record wins
      if (sku !== '') seen.add(seenKey);

      if (reason !== null) {
        errors.push({ seller: sellerId, sku, reason });
        continue;
      }

      // 4. import: a known (seller id, sku) updates the same product, a new one gets the next id
      const mapping = db.prepare('SELECT productId FROM seller_products WHERE sellerId = ? AND sku = ?').get(sellerId, sku) as { productId: string } | undefined;
      const description = typeof rec.description === 'string' ? rec.description : ''; // verbatim, never cleaned
      if (mapping) {
        db.prepare('UPDATE products SET name = ?, category = ?, priceCents = ?, stock = ?, description = ? WHERE id = ?')
          .run(rec.name as string, rec.category as string, rec.priceCents as number, rec.stock as number, description, mapping.productId);
        updated += 1;
      } else {
        const id = `p-${nextId++}`;
        db.prepare('INSERT INTO products (id, name, category, priceCents, stock, description, seller) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, rec.name as string, rec.category as string, rec.priceCents as number, rec.stock as number, description, sellerName);
        db.prepare('INSERT INTO seller_products (sellerId, sku, productId) VALUES (?, ?, ?)').run(sellerId, sku, id);
        imported += 1;
      }
    }
  }

  return { imported, updated, skipped: errors.length, errors };
}
