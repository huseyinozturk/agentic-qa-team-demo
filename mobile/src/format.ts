// Pure helpers. No React, no browser code: this file also runs in Node.
// All money maths is integer cents.

/** 1083 -> "USD 10.83" (always two decimals, no thousands separator). */
export function formatCents(cents: number): string {
  const n = Number.isInteger(cents) ? cents : Math.floor(cents);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const units = Math.floor(abs / 100);
  const rest = abs % 100;
  return `${sign}USD ${units}.${String(rest).padStart(2, '0')}`;
}

/** The sum of the line quantities (the cart badge). */
export function cartBadgeCount(cart: { lines: { qty: number }[] }): number {
  return cart.lines.reduce((n, line) => n + line.qty, 0);
}

/** Math.ceil(total / pageSize), at least 1. */
export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}
