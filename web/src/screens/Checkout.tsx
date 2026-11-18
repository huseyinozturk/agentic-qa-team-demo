// Checkout: the total, one payment method, pay; then the order page or an error.
import { useState } from 'react';
import type { Api, Cart, Order } from '../api.ts';
import { ApiError } from '../api.ts';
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
  cart,
  onCartChange,
  onUnauthorized,
}: {
  api: Api;
  cart: Cart | null;
  onCartChange: (cart: Cart) => void;
  onUnauthorized: () => void;
}) {
  const [method, setMethod] = useState('card');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const pay = async () => {
    setError('');
    setBusy(true);
    try {
      const order: Order = await api.checkout(method);
      if (order.status === 'paid') {
        // a paid order empties the cart
        onCartChange(EMPTY_CART);
        window.location.hash = `#/order/${order.id}`;
      } else {
        setError(statusText(order.status));
      }
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 401) {
          setBusy(false);
          return onUnauthorized();
        }
        if (e.code === 'cart_empty') setError('Your cart is empty');
        else setError('Could not check out');
      } else {
        setError('Could not check out');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h1>Checkout</h1>
      <p data-testid="checkout-total-text">Total {formatCents(cart ? cart.totalCents : 0)}</p>
      <select data-testid="payment-method-select" value={method} onChange={(e) => setMethod(e.target.value)}>
        <option value="card">Card</option>
      </select>
      <button data-testid="pay-button" type="button" onClick={pay} disabled={busy}>Pay now</button>
      {error !== '' && <p data-testid="checkout-error-text" className="error-text">{error}</p>}
    </section>
  );
}
