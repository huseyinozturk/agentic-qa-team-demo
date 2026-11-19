// TokenMart (Expo / React Native), the mobile twin of the web app.
// State router (no library), header + tab bar always shown, the token in
// memory only, the home filters kept here so they survive navigation.
// Seeded bugs are small isFlagOn branches next to the correct code; with the
// flags off (the default) every behaviour is the correct one.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { createApi, type Api, type Cart } from './src/api.ts';
import { isFlagOn, loadFlags } from './src/flags.ts';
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
  const [flags, setFlags] = useState<Record<string, boolean>>({}); // loaded once at start, passed down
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

  // "Back to products" keeps the filters; with the iOS bug on, they are reset instead.
  const onBackToList = useCallback(() => {
    if (Platform.OS === 'ios' && isFlagOn(flags, 'MOB-ios-back-resets-filters')) {
      // correct: the filters survive navigation
      setFilters(EMPTY_FILTERS); // SEEDED BUG MOB-ios-back-resets-filters: when ON (iOS only) back-to-list resets the filters instead of keeping them
    }
    setScreen({ name: 'home' });
  }, [flags]);

  // the Android hardware back button: a screen-aware back, registered and removed with the component
  useEffect(() => {
    const onBackPress = (): boolean => {
      if (Platform.OS === 'android' && screen.name === 'checkout' && isFlagOn(flags, 'MOB-android-hardware-back-exits-checkout')) {
        // correct: back from checkout goes to the cart
        return false; // SEEDED BUG MOB-android-hardware-back-exits-checkout: when ON (Android only) the press is not handled on checkout, so the app leaves
      }
      if (screen.name === 'order' || screen.name === 'cart' || screen.name === 'product' || screen.name === 'signin') {
        setScreen({ name: 'home' });
        return true;
      }
      if (screen.name === 'checkout') {
        setScreen({ name: 'cart' });
        return true;
      }
      return false; // on home the system does its default (leaves the app)
    };
    const sub = BackHandler.addEventListener('hardwareBackPress', onBackPress);
    return () => sub.remove();
  }, [screen, flags]);

  if (!ready) {
    return (
      <View style={styles.app}>
        <StatusBar style="light" />
        <Text>Loading...</Text>
      </View>
    );
  }

  const badgeCount = cart ? cartBadgeCount(cart) : 0;

  return (
    <SafeAreaView style={styles.app}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <TouchableOpacity testID="nav-home-link" style={styles.headerLink} onPress={goHome}>
          <Text style={styles.headerText}>TokenMart</Text>
        </TouchableOpacity>
        <TouchableOpacity testID="nav-cart-link" accessible={false} style={styles.headerLink} onPress={goCart}>
          <View style={styles.cartLabel}><Text style={styles.headerText}>Cart (</Text>{renderBadge(badgeCount)}<Text style={styles.headerText}>)</Text></View>
        </TouchableOpacity>
        {session === null ? (
          <TouchableOpacity testID="nav-signin-link" style={styles.headerLink} onPress={() => setScreen({ name: 'signin' })}>
            <Text style={styles.headerText}>Sign in</Text>
          </TouchableOpacity>
        ) : (
          <Text testID="signed-in-email-text" style={styles.headerText}>{renderEmail(session)}</Text>
        )}
        <Text testID="build-id-text" style={styles.headerText}>{BUILD_ID}</Text>
      </View>

      <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
      {screen.name === 'signin' ? (
        <SignIn api={api} onAuth={onAuth} />
      ) : screen.name === 'product' ? (
        <Product api={api} flags={flags} id={screen.id} onCartChange={onCartChange} onUnauthorized={onUnauthorized} onBack={onBackToList} goCart={goCart} />
      ) : screen.name === 'cart' ? (
        <CartScreen api={api} flags={flags} cart={cart} onCartChange={onCartChange} onUnauthorized={onUnauthorized} goCheckout={goCheckout} />
      ) : screen.name === 'checkout' ? (
        <Checkout api={api} flags={flags} cart={cart} onCartChange={onCartChange} onUnauthorized={onUnauthorized} goOrder={(id) => setScreen({ name: 'order', id })} />
      ) : screen.name === 'order' ? (
        <Order api={api} id={screen.id} onUnauthorized={onUnauthorized} goHome={goHome} />
      ) : (
        <Home api={api} flags={flags} filters={filters} setFilters={setFilters} onProduct={(id) => setScreen({ name: 'product', id })} />
      )}
      </ScrollView>

      <View style={styles.tabBar}>
        <TouchableOpacity testID="tab-home" style={styles.tab} onPress={goHome}>
          <Text style={styles.tabText}>Home</Text>
        </TouchableOpacity>
        <TouchableOpacity testID="tab-cart" style={styles.tab} onPress={goCart}>
          <Text style={styles.tabText}>Cart</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );

  // correct: the badge always shows the number of units in the cart
  function renderBadge(count: number): React.ReactElement {
    if (Platform.OS === 'android' && count === 0 && isFlagOn(flags, 'MOB-android-badge-hidden-when-zero')) {
      return <Text>{''}</Text>; // SEEDED BUG MOB-android-badge-hidden-when-zero: when ON (Android only) the badge is not rendered when the count is 0
    }
    return <Text testID="cart-badge" style={styles.headerText}>{count}</Text>;
  }

  // correct: the header shows the signed-in e-mail exactly as entered
  function renderEmail(email: string): string {
    if (Platform.OS === 'ios' && isFlagOn(flags, 'MOB-ios-email-shown-uppercase')) {
      return email.toUpperCase(); // SEEDED BUG MOB-ios-email-shown-uppercase: when ON (iOS only) the e-mail is shown in upper case
    }
    return email;
  }
}

const styles = StyleSheet.create({
  app: { flex: 1 },
  body: { flex: 1 },
  cartLabel: { flexDirection: 'row' },
  header: { backgroundColor: '#123', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 16, padding: 12 },
  headerLink: {},
  headerText: { color: '#fff', fontSize: 14 },
  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderColor: '#ccc' },
  tab: { flex: 1, alignItems: 'center', padding: 10 },
  tabText: { color: '#123', fontWeight: 'bold' },
});
