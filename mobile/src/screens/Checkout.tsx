// Checkout: the total, one payment method, pay; then the order screen or an error.
// The pay button is guarded: disabled while a payment runs, and a second tap
// while one is running is ignored (synchronous ref).
import { useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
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
  flags,
  cart,
  onCartChange,
  onUnauthorized,
  goOrder,
}: {
  api: Api;
  flags: Record<string, boolean>; // loaded once at start; no flag is used yet
  cart: Cart | null;
  onCartChange: (cart: Cart) => void;
  onUnauthorized: () => void;
  goOrder: (id: string) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const payingRef = useRef(false);

  const pay = async () => {
    if (payingRef.current) return; // ignore a second tap while a payment runs
    payingRef.current = true;
    setBusy(true);
    setError('');
    try {
      const order: Order = await api.checkout('card');
      if (order.status === 'paid') {
        // usually empty now; after a late approval, what was added later is still in it
        onCartChange(await api.getCart().catch(() => EMPTY_CART));
        goOrder(order.id);
      } else {
        setError(statusText(order.status));
      }
    } catch (e) {
      if (e instanceof ApiError) {
        if (e.status === 401) {
          setBusy(false);
          return onUnauthorized();
        }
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
      payingRef.current = false;
      setBusy(false);
    }
  };

  return (
    <View style={styles.screen}>
      <Text style={styles.h1}>Checkout</Text>
      <Text testID="checkout-total-text">Total {formatCents(cart ? cart.totalCents : 0)}</Text>
      <TouchableOpacity testID="payment-method-card" style={styles.method} onPress={() => {}}>
        <Text style={styles.methodOn}>Card</Text>
      </TouchableOpacity>
      <TouchableOpacity testID="pay-button" style={styles.button} onPress={pay} disabled={busy}>
        <Text style={styles.buttonText}>Pay now</Text>
      </TouchableOpacity>
      {error !== '' ? <Text testID="checkout-error-text" style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 8 },
  h1: { fontSize: 24, fontWeight: 'bold', marginVertical: 8 },
  method: { borderWidth: 1, borderColor: '#123', borderRadius: 12, padding: 6, alignSelf: 'flex-start' },
  methodOn: { fontWeight: 'bold' },
  button: { backgroundColor: '#123', borderRadius: 4, padding: 10, alignSelf: 'flex-start' },
  buttonText: { color: '#fff' },
  error: { color: '#a00' },
});
