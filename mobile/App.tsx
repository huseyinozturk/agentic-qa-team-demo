// TokenMart (Expo / React Native), the mobile twin of the web app.
// State router (no library), header + tab bar always shown, the token in
// memory only, the home filters kept here so they survive navigation.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { createApi, type Api, type Cart } from './src/api.ts';
import { loadFlags } from './src/flags.ts';
import { cartBadgeCount } from './src/format.ts';
import { API_URL, BUILD_ID } from './src/config.ts';
import SignIn from './src/screens/SignIn.tsx';
import Home, { EMPTY_FILTERS, type HomeFilters } from './src/screens/Home.tsx';
import Product from './src/screens/Product.tsx';
import CartScreen from './src/screens/Cart.tsx';
import Checkout from './src/screens/Checkout.tsx';
import Order from './src/screens/Order.tsx';

type Screen =
  | { name: 'home' }
  | { name: 'product'; id: string }
  | { name: 'cart' }
  | { name: 'checkout' }
  | { name: 'order'; id: string }
  | { name: 'signin' };

export default function App() {
  // the api client holds the token in memory: after an app restart the user signs in again
  const apiRef = useRef<Api | null>(null);
  if (apiRef.current === null) apiRef.current = createApi(API_URL);
  const api = apiRef.current;

  const [ready, setReady] = useState(false);
  const [flags, setFlags] = useState<Record<string, boolean>>({}); // loaded once at start, passed down; no flag is used yet
  const [screen, setScreen] = useState<Screen>({ name: 'home' });
  const [cart, setCart] = useState<Cart | null>(null);
  const [session, setSession] = useState<string | null>(null); // the e-mail, null when signed out
  const [filters, setFilters] = useState<HomeFilters>(EMPTY_FILTERS);

  // load the flags once at start
  useEffect(() => {
    let live = true;
    loadFlags(api).then((f) => {
      if (!live) return;
      setFlags(f);
      setReady(true);
    });
    return () => {
      live = false;
    };
  }, [api]);

  // the badge follows the cart; load it once per session
  useEffect(() => {
    if (session) api.getCart().then(setCart).catch(() => setCart(null));
    else setCart(null);
  }, [session, api]); // eslint-disable-line react-hooks/exhaustive-deps

  const onAuth = useCallback((email: string) => {
    setSession(email);
    setScreen({ name: 'home' });
  }, []);

  // a request that fails with 401 sends the user to the sign-in screen
  const onUnauthorized = useCallback(() => {
    api.setToken(null);
    setSession(null);
    setCart(null);
    setScreen({ name: 'signin' });
  }, [api]);

  // the badge is refreshed after every cart change
  const onCartChange = useCallback((c: Cart) => setCart(c), []);

  const goHome = useCallback(() => setScreen({ name: 'home' }), []);
  const goCart = useCallback(() => setScreen({ name: 'cart' }), []);
  const goCheckout = useCallback(() => setScreen({ name: 'checkout' }), []);

  if (!ready) {
    return (
      <View style={styles.app}>
        <StatusBar style="light" />
        <Text>Loading...</Text>
      </View>
    );
  }

  return (
    <View style={styles.app}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <TouchableOpacity testID="nav-home-link" style={styles.headerLink} onPress={goHome}>
          <Text style={styles.headerText}>TokenMart</Text>
        </TouchableOpacity>
        <TouchableOpacity testID="nav-cart-link" style={styles.headerLink} onPress={goCart}>
          <Text style={styles.headerText}>Cart (<Text testID="cart-badge">{cart ? cartBadgeCount(cart) : 0}</Text>)</Text>
        </TouchableOpacity>
        {session === null ? (
          <TouchableOpacity testID="nav-signin-link" style={styles.headerLink} onPress={() => setScreen({ name: 'signin' })}>
            <Text style={styles.headerText}>Sign in</Text>
          </TouchableOpacity>
        ) : (
          <Text testID="signed-in-email-text" style={styles.headerText}>{session}</Text>
        )}
        <Text testID="build-id-text" style={styles.headerText}>{BUILD_ID}</Text>
      </View>

      {screen.name === 'signin' ? (
        <SignIn api={api} onAuth={onAuth} />
      ) : screen.name === 'product' ? (
        <Product api={api} flags={flags} id={screen.id} onCartChange={onCartChange} onUnauthorized={onUnauthorized} onBack={goHome} goCart={goCart} />
      ) : screen.name === 'cart' ? (
        <CartScreen api={api} flags={flags} cart={cart} onCartChange={onCartChange} onUnauthorized={onUnauthorized} goCheckout={goCheckout} />
      ) : screen.name === 'checkout' ? (
        <Checkout api={api} flags={flags} cart={cart} onCartChange={onCartChange} onUnauthorized={onUnauthorized} goOrder={(id) => setScreen({ name: 'order', id })} />
      ) : screen.name === 'order' ? (
        <Order api={api} id={screen.id} onUnauthorized={onUnauthorized} goHome={goHome} />
      ) : (
        <Home api={api} flags={flags} filters={filters} setFilters={setFilters} onProduct={(id) => setScreen({ name: 'product', id })} />
      )}

      <View style={styles.tabBar}>
        <TouchableOpacity testID="tab-home" style={styles.tab} onPress={goHome}>
          <Text style={styles.tabText}>Home</Text>
        </TouchableOpacity>
        <TouchableOpacity testID="tab-cart" style={styles.tab} onPress={goCart}>
          <Text style={styles.tabText}>Cart</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  app: { flex: 1 },
  header: { backgroundColor: '#123', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 16, padding: 12 },
  headerLink: {},
  headerText: { color: '#fff', fontSize: 14 },
  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderColor: '#ccc' },
  tab: { flex: 1, alignItems: 'center', padding: 10 },
  tabText: { color: '#123', fontWeight: 'bold' },
});
