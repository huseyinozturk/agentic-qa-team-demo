// Cart: lines with remove buttons, totals, campaign code, link to checkout.
// The screen renders its own copy of the cart so a seeded bug can refresh the
// lines without refreshing the header badge (the badge follows App's cart).
import { useEffect, useState } from 'react';
import type { Api, Cart } from '../api.ts';
import { ApiError } from '../api.ts';
import { isFlagOn } from '../flags.ts';
import { formatCents } from '../format.ts';

export default function CartScreen({
  api,
  flags,
  cart,
  onCartChange,
  dropOlderAnswers,
  onUnauthorized,
}: {
  api: Api;
  flags: Record<string, boolean>;
  cart: Cart | null;
  onCartChange: (cart: Cart) => void;
  dropOlderAnswers: () => void;
  onUnauthorized: () => void;
}) {
  const [display, setDisplay] = useState<Cart | null>(cart);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // follow App's cart whenever it changes
  useEffect(() => {
    setDisplay(cart);
  }, [cart]);

  const empty = display === null || display.lines.length === 0;

  const remove = async (productId: string) => {
    setError('');
    setBusy(true);
    try {
      const c = await api.removeFromCart(productId);
      setDisplay(c); // the line disappears from the screen
      if (isFlagOn(flags, 'WEB-cart-badge-stale')) {
        // SEEDED BUG WEB-cart-badge-stale: when ON the badge is not refreshed after a removal (the header keeps the old cart)
        dropOlderAnswers(); // only the badge is wrong: a late answer must not bring the line back
      } else {
        onCartChange(c); // correct: the badge follows every cart change
      }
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
    if (!isFlagOn(flags, 'WEB-campaign-error-sticky')) {
      setError(''); // correct: every attempt starts with a clean error
    } // SEEDED BUG WEB-campaign-error-sticky: when ON the campaign error is not cleared on a new attempt, so it stays visible after a later success
    setBusy(true);
    try {
      const c = await api.applyCampaign(code);
      onCartChange(c);
      setDisplay(c);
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
          {display.lines.map((line) => (
            <div key={line.productId} data-testid={`cart-line-${line.productId}`} className="cart-line">
              <span>{line.productId}</span>
              <span data-testid={`cart-line-qty-${line.productId}`}>{line.qty}</span>
              <button data-testid={`cart-line-remove-${line.productId}`} type="button" onClick={() => remove(line.productId)} disabled={busy}>Remove</button>
            </div>
          ))}
          <p data-testid="cart-subtotal-text">Subtotal {formatCents(display.subtotalCents)}</p>
          <p data-testid="cart-discount-text">Discount {formatCents(display.discountCents)}</p>
          <p data-testid="cart-tax-text">Tax {formatCents(display.taxCents)}</p>
          <p data-testid="cart-total-text">Total {formatCents(display.totalCents)}</p>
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
