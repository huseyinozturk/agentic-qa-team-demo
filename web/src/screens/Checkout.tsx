// Checkout: the total, one payment method, pay; then the order page or an error.
// The pay button is guarded: disabled while a payment runs, and a second click
// while one is running is ignored (synchronous ref, so a double click cannot
// sneak past the React state update).
import { useRef, useState } from 'react';
import type { Api, Cart, Order } from '../api.ts';
import { ApiError } from '../api.ts';
import { isFlagOn } from '../flags.ts';
import { formatCents } from '../format.ts';

const EMPTY_CART: Cart = { lines: [], campaign: null, subtotalCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 };

function statusText(status: string): string {
  if (status === 'payment_declined') return 'Payment declined';
  if (status === 'payment_timeout') return 'Payment timed out, please try again';
  if (status === 'requires_action') return 'Extra verification required';
  return `Unexpected order status: ${status}`;
}

export default function Checkout({
  api,
  flags,
  cart,
  onCartChange,
  onUnauthorized,
}: {
  api: Api;
  flags: Record<string, boolean>;
  cart: Cart | null;
  onCartChange: (cart: Cart) => void;
  onUnauthorized: () => void;
}) {
  const [method, setMethod] = useState('card');
  const [methodTouched, setMethodTouched] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const payingRef = useRef(false);

  const guarded = !isFlagOn(flags, 'WEB-pay-double-submit'); // correct: the double-submit guard is always on

  const pay = async () => {
    if (guarded && payingRef.current) return; // correct: ignore a second click while a payment runs
    if (guarded) payingRef.current = true;
    if (guarded) setBusy(true); // SEEDED BUG WEB-pay-double-submit: when ON the guard is skipped, so a double click sends two checkout requests
    setError('');
    try {
      const order: Order = await api.checkout(method);
      if (order.status === 'paid') {
        // usually empty now; after a late approval, what was added later is still in it
        onCartChange(await api.getCart().catch(() => EMPTY_CART));
        window.location.hash = `#/order/${order.id}`;
      } else {
        setError(statusText(order.status));
      }
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 401) return onUnauthorized();
        if (e.code === 'cart_empty') {
          setError('Your cart is empty');
          onCartChange(EMPTY_CART); // a late approval can empty it while this screen is open
        }
        else if (e.code === 'insufficient_stock') setError('Not enough stock');
        else if (e.code === 'payment_result_unknown') setError('We are still checking your earlier payment. Please try again later.');
        else setError('Could not check out');
      } else {
        setError('Could not check out');
      }
    } finally {
      if (guarded) {
        payingRef.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <section>
      <h1>Checkout</h1>
      <p data-testid="checkout-total-text">Total {formatCents(cart ? cart.totalCents : 0)}</p>
      <select data-testid="payment-method-select" value={method} onChange={(e) => { setMethod(e.target.value); setMethodTouched(true); }}>
        <option value="card">Card</option>
      </select>
      {isFlagOn(flags, 'WEB-pay-button-hidden') && !methodTouched ? null : (
        // SEEDED BUG WEB-pay-button-hidden: when ON the pay button is not rendered until the payment method has been changed once
        <button data-testid="pay-button" type="button" onClick={pay} disabled={guarded ? busy : false}>Pay now</button>
      )}
      {error !== '' && <p data-testid="checkout-error-text" className="error-text">{error}</p>}
    </section>
  );
}
