// Cart: lines with remove buttons, totals, campaign code, link to checkout.
import { useState } from 'react';
import type { Api, Cart } from '../api.ts';
import { ApiError } from '../api.ts';
import { formatCents } from '../format.ts';

export default function CartScreen({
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
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const empty = cart === null || cart.lines.length === 0;

  const remove = async (productId: string) => {
    setError('');
    setBusy(true);
    try {
      const c = await api.removeFromCart(productId);
      onCartChange(c);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setBusy(false);
        return onUnauthorized();
      }
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    setError('');
    setBusy(true);
    try {
      const c = await api.applyCampaign(code);
      onCartChange(c);
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 401) {
          setBusy(false);
          return onUnauthorized();
        }
        if (e.status === 400) setError('This campaign has expired');
        else if (e.status === 404) setError('Unknown campaign code');
        else setError('Could not apply the campaign');
      } else {
        setError('Could not apply the campaign');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h1>Cart</h1>
      {empty ? (
        <p data-testid="cart-empty-text">Your cart is empty</p>
      ) : (
        <>
          {cart.lines.map((line) => (
            <div key={line.productId} data-testid={`cart-line-${line.productId}`} className="cart-line">
              <span>{line.productId}</span>
              <span data-testid={`cart-line-qty-${line.productId}`}>{line.qty}</span>
              <button data-testid={`cart-line-remove-${line.productId}`} type="button" onClick={() => remove(line.productId)} disabled={busy}>Remove</button>
            </div>
          ))}
          <p data-testid="cart-subtotal-text">Subtotal {formatCents(cart.subtotalCents)}</p>
          <p data-testid="cart-discount-text">Discount {formatCents(cart.discountCents)}</p>
          <p data-testid="cart-tax-text">Tax {formatCents(cart.taxCents)}</p>
          <p data-testid="cart-total-text">Total {formatCents(cart.totalCents)}</p>
          <input data-testid="campaign-input" type="text" value={code} placeholder="Campaign code" onChange={(e) => setCode(e.target.value)} />
          <button data-testid="apply-campaign-button" type="button" onClick={apply} disabled={busy || code === ''}>Apply</button>
          {error !== '' && <p data-testid="campaign-error-text" className="error-text">{error}</p>}
          <p>
            <button data-testid="go-to-checkout-button" type="button" onClick={() => (window.location.hash = '#/checkout')}>Checkout</button>
          </p>
        </>
      )}
    </section>
  );
}
