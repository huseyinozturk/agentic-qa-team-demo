// Product detail: price, stock, quantity, add to cart.
// The quantity is a string until the click: an empty, fractional or below-1
// value is refused locally ("Quantity must be at least 1"), never sent.
import { useEffect, useState } from 'react';
import type { Api, Cart, Product } from '../api.ts';
import { ApiError } from '../api.ts';
import { isFlagOn } from '../flags.ts';
import { formatCents } from '../format.ts';

export default function Product({
  api,
  flags,
  id,
  onCartChange,
  onUnauthorized,
}: {
  api: Api;
  flags: Record<string, boolean>;
  id: string;
  onCartChange: (cart: Cart) => void;
  onUnauthorized: () => void;
}) {
  const [product, setProduct] = useState<Product | null>(null);
  const [qty, setQty] = useState('1');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // phase 7D-1: a change can rename this button and its test id (a seeded change,
  // not a bug); both ids are written literally so the runner can list them
  const basket = isFlagOn(flags, 'CHG-add-to-basket');

  useEffect(() => {
    let live = true;
    api
      .getProduct(id)
      .then((p) => {
        if (live) setProduct(p);
      })
      .catch(() => {
        if (live) setProduct(null);
      });
    return () => {
      live = false;
    };
  }, [api, id]);

  const add = async () => {
    if (!product) return;
    const n = Number(qty);
    if (isFlagOn(flags, 'WEB-quantity-zero-swallowed')) {
      // SEEDED BUG WEB-quantity-zero-swallowed: when ON the validation is skipped, the request is sent,
      // the backend answers 400 and the error is swallowed (no text, no navigation)
      setError('');
    } else if (qty.trim() === '' || !Number.isInteger(n) || n < 1) {
      setError('Quantity must be at least 1');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const cart = await api.addToCart(product.id, n);
      onCartChange(cart);
      window.location.hash = '#/cart'; // a successful add goes to the cart
    } catch (e) {
      if (isFlagOn(flags, 'WEB-quantity-zero-swallowed')) {
        // the 400 is swallowed: no text shown, no navigation
      } else if (e instanceof ApiError) {
        if (e.status === 401) {
          setBusy(false);
          return onUnauthorized();
        }
        if (e.status === 409) setError('Not enough stock');
        else if (e.status === 400 && e.code === 'quantity_limit') setError('At most 10 units per product');
        else setError('Could not add to cart');
      } else {
        setError('Could not add to cart');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <p>
        <a data-testid="back-to-list-link" href="#/">Back to products</a>
      </p>
      {product === null ? (
        <p>Product not found.</p>
      ) : (
        <>
          <h1 data-testid="product-name-text">{product.name}</h1>
          <p data-testid="product-price-text">{formatCents(product.priceCents)}</p>
          <p data-testid="product-stock-text">{product.stock} in stock</p>
          <p data-testid="product-seller-text">Sold by {product.seller ?? 'TokenMart'}</p>
          <p>{product.description}</p>
          <input data-testid="quantity-input" type="number" min={1} value={qty} onChange={(e) => setQty(e.target.value)} />
          {basket ? (
            <button data-testid="add-to-basket-button" type="button" onClick={add} disabled={busy || product.stock === 0}>Add to basket</button>
          ) : (
            <button data-testid="add-to-cart-button" type="button" onClick={add} disabled={busy || product.stock === 0}>Add to cart</button>
          )}
          <p data-testid="add-to-cart-error-text" className="error-text">{error}</p>
        </>
      )}
    </section>
  );
}
