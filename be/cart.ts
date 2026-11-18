// be/cart.ts: cart maths with the seeded-bug flags. All money is integer cents.
// Each bug is a small, obvious if (isOn(...)) branch next to the correct code.
import type { DatabaseSync } from 'node:sqlite';
import { ApiError, requireProduct, ensureCart, cartRow, campaignByCode } from './db.ts';
import { isOn } from './flags.ts';
import { now } from '../control/lib.ts';

const today = () => now().toISOString().slice(0, 10); // the simulated "now" (campaign validity)

// half-up rounding with pure integer arithmetic: floor((num + den/2) / den)
const halfUp = (num: number, den: number) => Math.floor((num + den / 2) / den);
const taxOf = (cents: number) => halfUp(cents * 825, 10_000); // 8.25 percent
const discountOf = (cents: number, percent: number) => halfUp(cents * percent, 100);

export type CartLine = { productId: string; qty: number; unitPriceCents: number; lineCents: number };
export type Cart = {
  lines: CartLine[];
  campaign: string | null;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
};

// The cart as the API returns it: current prices, campaign discount, 8.25 percent tax half up.
export function buildCart(db: DatabaseSync, userId: number): Cart {
  const cartId = ensureCart(db, userId);
  const rows = db.prepare('SELECT productId, qty, addedPriceCents FROM cart_lines WHERE cartId = ? ORDER BY productId ASC').all(cartId) as { productId: string; qty: number; addedPriceCents: number }[];
  const lines: CartLine[] = rows.map((r) => {
    const product = requireProduct(db, r.productId);
    let unit = product.priceCents; // correct: the unit price is always the current product price
    if (isOn('BE-stale-price')) unit = r.addedPriceCents; // SEEDED BUG BE-stale-price: keep the price from when the line was first added
    return { productId: r.productId, qty: r.qty, unitPriceCents: unit, lineCents: unit * r.qty };
  });
  const subtotalCents = lines.reduce((n, l) => n + l.lineCents, 0);
  let discountCents = 0;
  let campaign: string | null = null;
  const applied = cartRow(db, cartId).campaignCode;
  if (applied) {
    const c = campaignByCode(db, applied);
    if (c) {
      const expired = today() > c.validUntil;
      const valid = !expired || isOn('BE-campaign-expired-applied'); // SEEDED BUG BE-campaign-expired-applied: an expired code works like a valid one
      if (valid) {
        campaign = c.code;
        discountCents = discountOf(subtotalCents, c.percent);
        if (isOn('BE-campaign-stacks-twice')) discountCents *= 2; // SEEDED BUG BE-campaign-stacks-twice: the discount is calculated twice
      }
    }
  }
  const taxable = subtotalCents - discountCents;
  const taxCents = isOn('BE-rounding-error')
    ? Math.floor((taxable * 825) / 10_000) // SEEDED BUG BE-rounding-error: tax floored instead of half up
    : taxOf(taxable);
  return { lines, campaign, subtotalCents, discountCents, taxCents, totalCents: subtotalCents - discountCents + taxCents };
}

// Add qty of a product; quantities add up per product.
export function addItem(db: DatabaseSync, userId: number, productId: unknown, qty: unknown): Cart {
  if (typeof productId !== 'string' || !Number.isInteger(qty) || (qty as number) <= 0)
    throw new ApiError(400, 'invalid_quantity');
  const product = requireProduct(db, productId); // 404 not_found when the product does not exist
  const cartId = ensureCart(db, userId);
  const existing = (db.prepare('SELECT qty FROM cart_lines WHERE cartId = ? AND productId = ?').get(cartId, productId) as { qty: number } | undefined)?.qty ?? 0;
  if (existing + qty > 10) throw new ApiError(400, 'quantity_limit'); // at most 10 units of one product, checked first
  if (!isOn('BE-oversell-race') && existing + (qty as number) > product.stock) {
    // correct: refuse more units than the stock holds
    throw new ApiError(409, 'insufficient_stock'); // SEEDED BUG BE-oversell-race: this check is skipped when ON
  }
  if (existing > 0) db.prepare('UPDATE cart_lines SET qty = ? WHERE cartId = ? AND productId = ?').run(existing + qty, cartId, productId);
  else db.prepare('INSERT INTO cart_lines (cartId, productId, qty, addedPriceCents) VALUES (?, ?, ?, ?)').run(cartId, productId, qty, product.priceCents);
  return buildCart(db, userId);
}

// Remove a line; no error if it was not there.
export function removeItem(db: DatabaseSync, userId: number, productId: string): Cart {
  const cartId = ensureCart(db, userId);
  db.prepare('DELETE FROM cart_lines WHERE cartId = ? AND productId = ?').run(cartId, productId);
  return buildCart(db, userId);
}

// Apply a campaign code; unknown and expired codes are refused (unless a bug flag says otherwise).
export function applyCampaign(db: DatabaseSync, userId: number, code: unknown): Cart {
  if (typeof code !== 'string' || !code) throw new ApiError(404, 'campaign_unknown');
  const c = campaignByCode(db, code);
  if (!c) throw new ApiError(404, 'campaign_unknown');
  const expired = today() > c.validUntil;
  if (expired && !isOn('BE-campaign-expired-applied')) {
    // correct: an expired code is refused
    throw new ApiError(400, 'campaign_expired'); // SEEDED BUG BE-campaign-expired-applied: accepted when ON
  }
  const cartId = ensureCart(db, userId);
  db.prepare('UPDATE carts SET campaignCode = ? WHERE id = ?').run(code, cartId);
  return buildCart(db, userId);
}
