// Cart: lines with remove buttons, totals, campaign code, link to checkout.
// The screen renders its own copy of the cart so a seeded bug can refresh the
// lines without refreshing the header badge (the badge follows App's cart).
import { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import type { Api, Cart } from '../api.ts';
import { ApiError } from '../api.ts';
import { isFlagOn } from '../flags.ts';
import { formatCents } from '../format.ts';

export default function CartScreen({
  api,
  flags,
  cart,
  onCartChange,
  onUnauthorized,
  goCheckout,
}: {
  api: Api;
  flags: Record<string, boolean>;
  cart: Cart | null;
  onCartChange: (cart: Cart) => void;
  onUnauthorized: () => void;
  goCheckout: () => void;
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
      if (isFlagOn(flags, 'MOB-cart-badge-stale')) {
        // SEEDED BUG MOB-cart-badge-stale: when ON the badge is not refreshed after a removal (the header keeps the old cart)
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
    if (!isFlagOn(flags, 'MOB-campaign-error-sticky')) {
      setError(''); // correct: every attempt starts with a clean error
    } // SEEDED BUG MOB-campaign-error-sticky: when ON the campaign error is not cleared on a new attempt, so it stays visible after a later success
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
    <View style={styles.screen}>
      <Text style={styles.h1}>Cart</Text>
      {empty ? (
        <Text testID="cart-empty-text">Your cart is empty</Text>
      ) : (
        <>
          {display.lines.map((line) => (
            <View testID={`cart-line-${line.productId}`} style={styles.line} key={line.productId}>
              <Text>{line.productId}</Text>
              <Text testID={`cart-line-qty-${line.productId}`}>{line.qty}</Text>
              <TouchableOpacity testID={`cart-line-remove-${line.productId}`} style={styles.button} onPress={() => remove(line.productId)} disabled={busy}>
                <Text style={styles.buttonText}>Remove</Text>
              </TouchableOpacity>
            </View>
          ))}
          <Text testID="cart-subtotal-text">Subtotal {formatCents(display.subtotalCents)}</Text>
          <Text testID="cart-discount-text">Discount {formatCents(display.discountCents)}</Text>
          <Text testID="cart-tax-text">Tax {formatCents(display.taxCents)}</Text>
          <Text testID="cart-total-text">Total {formatCents(display.totalCents)}</Text>
          <TextInput testID="campaign-input" style={styles.input} value={code} placeholder="Campaign code" autoCapitalize="characters" onChangeText={setCode} />
          <TouchableOpacity testID="apply-campaign-button" style={styles.button} onPress={apply} disabled={busy || code === ''}>
            <Text style={styles.buttonText}>Apply</Text>
          </TouchableOpacity>
          {error !== '' ? <Text testID="campaign-error-text" style={styles.error}>{error}</Text> : null}
          <TouchableOpacity testID="go-to-checkout-button" style={styles.button} onPress={goCheckout}>
            <Text style={styles.buttonText}>Checkout</Text>
          </TouchableOpacity>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 8 },
  h1: { fontSize: 24, fontWeight: 'bold', marginVertical: 8 },
  input: { borderWidth: 1, borderColor: '#999', borderRadius: 4, padding: 8, minWidth: 200 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 4 },
  button: { backgroundColor: '#123', borderRadius: 4, padding: 10 },
  buttonText: { color: '#fff' },
  error: { color: '#a00' },
});
