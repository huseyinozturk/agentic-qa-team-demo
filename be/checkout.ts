// be/checkout.ts: orders, the checkout flow (calls the payment provider) and
// the payment webhook handler. paidCents counts ONLY webhook-confirmed money.
import type { DatabaseSync } from 'node:sqlite';
import { ApiError, ensureCart } from './db.ts';
import { isOn } from './flags.ts';
import { buildCart, type CartLine } from './cart.ts';

export type PaymentConfig = { paymentUrl: string; paymentClientTimeoutMs: number };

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

export function getOrder(db: DatabaseSync, userId: number, orderId: number) {
  const row = orderRow(db, orderId);
  if (!row || row.userId !== userId) throw new ApiError(404, 'not_found'); // unknown or not the user's
  return { id: `o-${row.id}`, status: row.status, totalCents: row.totalCents, paidCents: row.paidCents, lines: orderLines(db, orderId) };
}

// --- checkout ---

// Create the order, call the payment provider, then update the order.
// The order row is created BEFORE the payment call, so a webhook that arrives
// early (while the provider is answering) is handled correctly.
export async function checkout(db: DatabaseSync, userId: number, paymentMethod: unknown, cfg: PaymentConfig) {
  if (typeof paymentMethod !== 'string' || !paymentMethod) throw new ApiError(400, 'bad_request');
  const cart = buildCart(db, userId);
  if (cart.lines.length === 0) throw new ApiError(400, 'cart_empty');
  const orderId = createOrder(db, userId, 'pending', cart.totalCents, cart.lines);

  let status: string;
  try {
    const res = await fetch(`${cfg.paymentUrl}/payments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: `o-${orderId}`, amountCents: cart.totalCents, method: paymentMethod }),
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

  setOrderStatus(db, orderId, status);
  if (status === 'paid') {
    // stock goes down by each line quantity, the cart is emptied; paidCents is NOT touched here
    const dec = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?');
    for (const l of cart.lines) dec.run(l.qty, l.productId);
    const cartId = ensureCart(db, userId);
    db.prepare('DELETE FROM cart_lines WHERE cartId = ?').run(cartId);
    db.prepare('UPDATE carts SET campaignCode = NULL WHERE id = ?').run(cartId);
  }
  // every non-paid case: stock unchanged, cart kept
  return getOrder(db, userId, orderId);
}

// --- the payment webhook ---

// The first time an eventId is seen: add amountCents to paidCents and set the order paid.
// A repeated eventId is ignored (still 200). paidCents comes only from here.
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
  return { ok: true };
}
