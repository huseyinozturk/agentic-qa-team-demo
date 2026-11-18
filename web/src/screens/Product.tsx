// Product detail: price, stock, quantity, add to cart.
import { useEffect, useState } from 'react';
import type { Api, Cart, Product } from '../api.ts';
import { ApiError } from '../api.ts';
import { formatCents } from '../format.ts';

export default function Product({
  api,
  id,
  onCartChange,
  onUnauthorized,
}: {
  api: Api;
  id: string;
  onCartChange: (cart: Cart) => void;
  onUnauthorized: () => void;
}) {
  const [product, setProduct] = useState<Product | null>(null);
  const [qty, setQty] = useState(1);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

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
    setError('');
    setBusy(true);
    try {
      const cart = await api.addToCart(product.id, qty);
      onCartChange(cart);
      window.location.hash = '#/cart'; // a successful add goes to the cart
    } catch (e) {
      if (e instanceof ApiError) {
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
          <p>{product.description}</p>
          <input data-testid="quantity-input" type="number" min={1} value={qty} onChange={(e) => setQty(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
          <button data-testid="add-to-cart-button" type="button" onClick={add} disabled={busy || product.stock === 0}>Add to cart</button>
          {error !== '' && <p data-testid="add-to-cart-error-text" className="error-text">{error}</p>}
        </>
      )}
    </section>
  );
}
