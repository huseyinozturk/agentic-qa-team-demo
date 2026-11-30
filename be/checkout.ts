// be/checkout.ts: orders, the checkout flow (calls the payment provider), the
// payment webhook handler, and shipments through the shipping carrier.
// paidCents counts ONLY webhook-confirmed money.
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ApiError, cartRow, ensureCart, requireProduct } from './db.ts';
import { isOn } from './flags.ts';
import { buildCart, type CartLine } from './cart.ts';

export type PaymentConfig = { paymentUrl: string; paymentClientTimeoutMs: number };
export type ShipConfig = { shippingUrl: string; shippingClientTimeoutMs: number };

// The shop has no address form: a fixed fake address is sent to the carrier.
const SHIP_ADDRESS = { line1: '1 Example Street', city: 'Sample Town', postalCode: '12345', country: 'US' };

// --- orders (SQLite, so paid amounts and seen event ids survive a restart) ---

export function createOrder(db: DatabaseSync, userId: number, status: string, totalCents: number, lines: CartLine[]): number {
  db.prepare('INSERT INTO orders (userId, status, totalCents, paidCents) VALUES (?, ?, ?, 0)').run(userId, status, totalCents);
  const orderId = (db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
  const ins = db.prepare('INSERT INTO order_lines (orderId, productId, qty, unitPriceCents, lineCents) VALUES (?, ?, ?, ?, ?)');
  for (const l of lines) ins.run(orderId, l.productId, l.qty, l.unitPriceCents, l.lineCents);
  return orderId;
}

export function orderRow(db: DatabaseSync, orderId: number): { id: number; userId: number; status: string; totalCents: number; paidCents: number } | undefined {
  return db.prepare('SELECT id, userId, status, totalCents, paidCents FROM orders WHERE id = ?').get(orderId) as { id: number; userId: number; status: string; totalCents: number; paidCents: number } | undefined;
}

export function setOrderStatus(db: DatabaseSync, orderId: number, status: string): void {
  db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, orderId);
}

export function orderLines(db: DatabaseSync, orderId: number): CartLine[] {
  return db.prepare('SELECT productId, qty, unitPriceCents, lineCents FROM order_lines WHERE orderId = ? ORDER BY productId ASC').all(orderId) as CartLine[];
}

// The shipment part of the order JSON: { trackingCode, status } when there is
// one, the error code when creation failed, null/null for orders that were
// never paid (the carrier is never called for them).
function shipmentInfo(db: DatabaseSync, orderId: number): { shipment: { trackingCode: string; status: string } | null; shipmentError: string | null } {
  const row = db.prepare('SELECT trackingCode, status, error FROM shipments WHERE orderId = ?').get(orderId) as { trackingCode: string | null; status: string | null; error: string | null } | undefined;
  if (!row) return { shipment: null, shipmentError: null };
  if (row.trackingCode) return { shipment: { trackingCode: row.trackingCode, status: row.status ?? 'created' }, shipmentError: null };
  return { shipment: null, shipmentError: row.error };
}

// Statuses rank created (0) < in_transit (1) < delivered (2); `lost` applies
// from created or in_transit. A lower or equal rank is ignored, and delivered
// and lost are final.
function shouldApplyStatus(stored: string, reported: string): boolean {
  if (stored === 'delivered' || stored === 'lost') return false; // final
  if (reported === 'lost') return stored === 'created' || stored === 'in_transit';
  const rank: Record<string, number> = { created: 0, in_transit: 1, delivered: 2 };
  if (reported in rank) return rank[reported] > (rank[stored] ?? -1);
  return false; // an unknown reported status is ignored
}

export async function getOrder(db: DatabaseSync, userId: number, orderId: number, shipCfg?: ShipConfig) {
  const row = orderRow(db, orderId);
  if (!row) throw new ApiError(404, 'not_found'); // unknown order
  // correct: another customer's order answers 404, like an unknown one (API §6.1)
  // SEEDED BUG BE-order-visible-to-others: when ON the owner check is skipped, so any signed-in customer can read the order
  if (row.userId !== userId && !isOn('BE-order-visible-to-others')) throw new ApiError(404, 'not_found');
  // follow the carrier: if there is a tracking code, ask it for the current status
  const stored = db.prepare('SELECT trackingCode, status FROM shipments WHERE orderId = ?').get(orderId) as { trackingCode: string | null; status: string | null } | undefined;
  if (stored?.trackingCode && shipCfg) {
    try {
      const res = await fetch(`${shipCfg.shippingUrl}/shipments/${encodeURIComponent(stored.trackingCode)}`, {
        signal: AbortSignal.timeout(shipCfg.shippingClientTimeoutMs),
      });
      if (res.status === 200) {
        const b = (await res.json()) as { status?: unknown };
        const reported = typeof b.status === 'string' ? b.status : '';
        if (reported) {
          if (shouldApplyStatus(stored.status ?? 'created', reported) || isOn('BE-tracking-accepts-regression')) {
            // correct: a tracking status only moves forward; a backwards status from the carrier is ignored
            db.prepare('UPDATE shipments SET status = ? WHERE orderId = ?').run(reported, orderId);
            // SEEDED BUG BE-tracking-accepts-regression: when ON the rule is skipped, so whatever the carrier reports is stored and shown
          }
        }
      }
    } catch {
      // the carrier cannot be reached: return the stored status
    }
  }
  return { id: `o-${row.id}`, status: row.status, totalCents: row.totalCents, paidCents: row.paidCents, lines: orderLines(db, orderId), ...shipmentInfo(db, orderId) };
}

// --- checkout ---

// Create the order, call the payment provider, then update the order.
// The order row is created BEFORE the payment call, so a webhook that arrives
// early (while the provider is answering) is handled correctly.
export async function checkout(db: DatabaseSync, userId: number, paymentMethod: unknown, cfg: PaymentConfig & ShipConfig) {
  if (paymentMethod !== 'card') throw new ApiError(400, 'bad_request'); // card is the only method
  // an earlier payment without an answer may have been approved since: never charge twice (PRD §6.4)
  const approvedLate = await resolveOpenPayments(db, userId, cfg);
  if (approvedLate !== null) return getOrder(db, userId, approvedLate);
  const cart = buildCart(db, userId);
  if (cart.lines.length === 0) throw new ApiError(400, 'cart_empty');
  // the stock can have dropped since the product was added: refuse before any
  // payment. BE-oversell-race skips this check too (see be/cart.ts).
  if (!isOn('BE-oversell-race') && cart.lines.some((l) => l.qty > requireProduct(db, l.productId).stock))
    throw new ApiError(409, 'insufficient_stock');
  const orderId = createOrder(db, userId, 'pending', cart.totalCents, cart.lines);

  const reference = crypto.randomUUID(); // order ids start again after a reset, a reference never does
  let status: string;
  try {
    const res = await fetch(`${cfg.paymentUrl}/payments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: `o-${orderId}`, amountCents: cart.totalCents, method: paymentMethod, reference }),
      signal: AbortSignal.timeout(cfg.paymentClientTimeoutMs), // give up after the client timeout
    });
    let b: { status?: string } = {};
    try { b = (await res.json()) as { status?: string }; } catch { /* empty body */ }
    if (res.status === 402) status = 'payment_declined';
    else if (res.status === 200 && b.status === 'approved') status = 'paid';
    else if (res.status === 200 && b.status === 'requires_action') status = 'requires_action';
    else status = 'payment_timeout';
  } catch {
    status = 'payment_timeout'; // client timeout or unreachable provider
  }

  // the webhook can arrive while the answer is missing: then the result is known
  if (status === 'payment_timeout' && orderRow(db, orderId)?.status === 'paid') status = 'paid';
  setOrderStatus(db, orderId, status);
  if (status === 'payment_timeout')
    db.prepare('INSERT INTO open_payments (orderId, userId, reference, campaignCode) VALUES (?, ?, ?, ?)').run(orderId, userId, reference, cart.campaign);
  if (status === 'paid') {
    // stock goes down by each line quantity, the cart is emptied; paidCents is NOT touched here
    const dec = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?');
    for (const l of cart.lines) dec.run(l.qty, l.productId);
    const cartId = ensureCart(db, userId);
    db.prepare('DELETE FROM cart_lines WHERE cartId = ?').run(cartId);
    db.prepare('UPDATE carts SET campaignCode = NULL WHERE id = ?').run(cartId);
    // a paid order gets a shipment; a shipping problem never fails the checkout
    await createShipment(db, orderId, cfg);
  }
  // every non-paid case: stock unchanged, cart kept, the carrier is never called
  return getOrder(db, userId, orderId);
}

// --- late approvals (PRD §6.4, API §5.5 and §5.6) ---
// open_payments holds the orders whose payment got no answer. Whoever removes
// the row first (the webhook or the next checkout) applies the result, so it is
// applied once.

const closeOpenPayment = (db: DatabaseSync, orderId: number): boolean =>
  db.prepare('DELETE FROM open_payments WHERE orderId = ?').run(orderId).changes === 1;

// The order is paid. Its units and its code leave the cart; what was added later
// stays. The stock is lowered only when it covers every line. Returns true when
// the caller must ask for a shipment. No await in here: nothing can come between.
function applyLateApproval(db: DatabaseSync, orderId: number): boolean {
  const open = db.prepare('SELECT userId, campaignCode FROM open_payments WHERE orderId = ?').get(orderId) as { userId: number; campaignCode: string | null } | undefined;
  if (!open || !closeOpenPayment(db, orderId)) return false;
  setOrderStatus(db, orderId, 'paid');
  const lines = orderLines(db, orderId);
  const cartId = ensureCart(db, open.userId);
  for (const l of lines) db.prepare('UPDATE cart_lines SET qty = qty - ? WHERE cartId = ? AND productId = ?').run(l.qty, cartId, l.productId);
  db.prepare('DELETE FROM cart_lines WHERE cartId = ? AND qty <= 0').run(cartId);
  if (open.campaignCode && cartRow(db, cartId).campaignCode === open.campaignCode)
    db.prepare('UPDATE carts SET campaignCode = NULL WHERE id = ?').run(cartId);
  if (lines.some((l) => l.qty > requireProduct(db, l.productId).stock)) {
    db.prepare("INSERT OR REPLACE INTO shipments (orderId, trackingCode, status, error) VALUES (?, NULL, NULL, 'insufficient_stock')").run(orderId);
    return false;
  }
  for (const l of lines) db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').run(l.qty, l.productId);
  return true;
}

// The checkout must still answer in less than 4 seconds (API §5.2), also when a
// new payment follows and gets no answer: so the question gets little time.
const RESULT_TIMEOUT_MS = 500;

// Ask the provider for the result of one payment. Only a clear answer counts;
// everything else (pending, no answer, no connection, an error) is unknown.
async function paymentResult(cfg: PaymentConfig, reference: string): Promise<'approved' | 'not_approved' | 'unknown'> {
  try {
    const res = await fetch(`${cfg.paymentUrl}/payments/${reference}`, { signal: AbortSignal.timeout(Math.min(RESULT_TIMEOUT_MS, cfg.paymentClientTimeoutMs)) });
    const b = (await res.json()) as { status?: string; error?: string };
    if (res.status === 200 && b.status === 'approved') return 'approved';
    if (res.status === 200 && (b.status === 'declined' || b.status === 'failed')) return 'not_approved';
    if (res.status === 404 && b.error === 'payment_not_found') return 'not_approved'; // the provider never got it
  } catch {
    // no answer or no connection
  }
  return 'unknown';
}

// Resolve the customer's payments without an answer. Returns the newest order
// that was approved late, or null when the customer can pay.
async function resolveOpenPayments(db: DatabaseSync, userId: number, cfg: PaymentConfig & ShipConfig): Promise<number | null> {
  const open = db.prepare('SELECT orderId, reference FROM open_payments WHERE userId = ? ORDER BY orderId ASC').all(userId) as { orderId: number; reference: string }[];
  const results = await Promise.all(open.map((o) => paymentResult(cfg, o.reference)));
  let approved: number | null = null;
  let unknown = false;
  for (const [i, { orderId }] of open.entries()) {
    const result = results[i];
    const stillOpen = db.prepare('SELECT 1 FROM open_payments WHERE orderId = ?').get(orderId) !== undefined;
    if (!stillOpen) {
      // the webhook or another checkout applied the result in the meantime
      if (orderRow(db, orderId)?.status === 'paid') approved = orderId;
    } else if (result === 'approved') {
      approved = orderId;
      if (applyLateApproval(db, orderId)) await createShipment(db, orderId, cfg);
    } else if (result === 'not_approved') closeOpenPayment(db, orderId);
    else unknown = true;
  }
  if (unknown) throw new ApiError(409, 'payment_result_unknown');
  return approved;
}

// --- shipments ---

// Ask the carrier for a shipment for a paid order. A shipping problem is
// recorded as an error code and never fails the checkout.
export async function createShipment(db: DatabaseSync, orderId: number, cfg: ShipConfig): Promise<void> {
  const storeError = (error: string) =>
    db.prepare('INSERT OR REPLACE INTO shipments (orderId, trackingCode, status, error) VALUES (?, NULL, NULL, ?)').run(orderId, error);
  try {
    const res = await fetch(`${cfg.shippingUrl}/shipments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: `o-${orderId}`, address: SHIP_ADDRESS }),
      signal: AbortSignal.timeout(cfg.shippingClientTimeoutMs),
    });
    let b: { trackingCode?: unknown; status?: unknown } = {};
    try { b = (await res.json()) as { trackingCode?: unknown; status?: unknown }; } catch { /* empty body */ }
    if (res.status === 200 && typeof b.trackingCode === 'string' && b.trackingCode) {
      db.prepare('INSERT OR REPLACE INTO shipments (orderId, trackingCode, status, error) VALUES (?, ?, ?, NULL)')
        .run(orderId, b.trackingCode, typeof b.status === 'string' && b.status ? b.status : 'created');
      return;
    }
    if (res.status === 422) {
      storeError('address_rejected');
      return;
    }
    storeError('shipping_unavailable'); // 503, outage, any other answer
  } catch (e) {
    const err = e as Error & { name?: string; cause?: { name?: string } };
    if (err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError') {
      storeError('shipping_timeout');
      return;
    }
    storeError('shipping_unavailable'); // cannot connect
  }
}

// --- the payment webhook ---

// The first time an eventId is seen: add amountCents to paidCents and set the order paid.
// A repeated eventId is ignored (still 200). paidCents comes only from here.
// ship: the order was approved late, and the caller must ask for its shipment.
export function handlePaymentWebhook(db: DatabaseSync, eventId: unknown, orderId: unknown, amountCents: unknown) {
  if (typeof eventId !== 'string' || !eventId || typeof orderId !== 'string' || !orderId.startsWith('o-') || !Number.isInteger(amountCents))
    throw new ApiError(400, 'bad_request');
  const oid = Number(orderId.slice(2));
  if (!orderRow(db, oid)) throw new ApiError(404, 'not_found'); // unknown order
  let first = true;
  if (!isOn('BE-duplicate-webhook-double-credit')) {
    // correct: remember the event id, ignore repeats
    const r = db.prepare('INSERT OR IGNORE INTO webhook_events (eventId, orderId) VALUES (?, ?)').run(eventId, oid);
    first = r.changes === 1;
  } // SEEDED BUG BE-duplicate-webhook-double-credit: when ON the de-duplication is skipped, so a repeated event adds the amount again
  if (first) db.prepare('UPDATE orders SET paidCents = paidCents + ?, status = ? WHERE id = ?').run(amountCents, 'paid', oid);
  return { ok: true, orderId: oid, ship: first && applyLateApproval(db, oid) };
}
