// Product detail: price, stock, seller, quantity, add to cart.
// The quantity is a string until the tap: an empty, fractional or below-1
// value is refused locally ("Quantity must be at least 1"), never sent.
import { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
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
  onBack,
  goCart,
}: {
  api: Api;
  flags: Record<string, boolean>; // loaded once at start; no flag is used yet
  id: string;
  onCartChange: (cart: Cart) => void;
  onUnauthorized: () => void;
  onBack: () => void;
  goCart: () => void;
}) {
  const [product, setProduct] = useState<Product | null>(null);
  const [qty, setQty] = useState('1');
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
    const n = Number(qty);
    if (isFlagOn(flags, 'MOB-quantity-zero-swallowed')) {
      // correct: an empty, fractional or below-1 quantity is refused locally, never sent
      // SEEDED BUG MOB-quantity-zero-swallowed: when ON the validation is skipped, the request is sent with 0,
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
      goCart(); // a successful add goes to the cart
    } catch (e) {
      if (isFlagOn(flags, 'MOB-quantity-zero-swallowed')) {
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
    <View style={styles.screen}>
      <TouchableOpacity testID="back-to-list-link" style={styles.link} onPress={onBack}>
        <Text style={styles.linkText}>Back to products</Text>
      </TouchableOpacity>
      {product === null ? (
        <Text>Product not found.</Text>
      ) : (
        <>
          <Text testID="product-name-text" style={styles.h1}>{product.name}</Text>
          <Text testID="product-price-text">{formatCents(product.priceCents)}</Text>
          <Text testID="product-stock-text">{product.stock} in stock</Text>
          <Text testID="product-seller-text">Sold by {product.seller ?? 'TokenMart'}</Text>
          <Text>{product.description}</Text>
          <TextInput testID="quantity-input" style={styles.input} value={qty} keyboardType="number-pad" onChangeText={setQty} />
          <TouchableOpacity testID="add-to-cart-button" style={styles.button} onPress={add} disabled={busy || product.stock === 0}>
            <Text style={styles.buttonText}>Add to cart</Text>
          </TouchableOpacity>
          <Text testID="add-to-cart-error-text" style={styles.error}>{error}</Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 8 },
  h1: { fontSize: 24, fontWeight: 'bold', marginVertical: 8 },
  input: { borderWidth: 1, borderColor: '#999', borderRadius: 4, padding: 8, width: 80 },
  button: { backgroundColor: '#123', borderRadius: 4, padding: 10, alignSelf: 'flex-start' },
  buttonText: { color: '#fff' },
  link: { alignSelf: 'flex-start', padding: 4 },
  linkText: { color: '#005' },
  error: { color: '#a00' },
});
