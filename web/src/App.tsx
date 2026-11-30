// Root component: header, hash routing, session, cart state and the home
// filters (kept here so they survive navigating to a product and back).
// The flags are loaded once at start (in main.tsx) and passed down.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Api, Cart } from './api.ts';
import { cartBadgeCount } from './format.ts';
import { isFlagOn } from './flags.ts';
import SignIn from './screens/SignIn.tsx';
import Home, { EMPTY_FILTERS, type HomeFilters } from './screens/Home.tsx';
import Product from './screens/Product.tsx';
import CartScreen from './screens/Cart.tsx';
import Checkout from './screens/Checkout.tsx';
import Order from './screens/Order.tsx';

function currentHash(): string {
  return window.location.hash || '#/';
}

type Session = { email: string };

export default function App({ api, flags, buildId }: { api: Api; flags: Record<string, boolean>; buildId: string }) {
  const [hash, setHash] = useState(currentHash);
  const [cart, setCart] = useState<Cart | null>(null);
  const [session, setSession] = useState<Session | null>(() =>
    api.getToken() ? { email: localStorage.getItem('tm-email') ?? '' } : null,
  );
  // the home filters live here, so they survive navigation inside the session
  const [filters, setFilters] = useState<HomeFilters>(EMPTY_FILTERS);

  // Re-render on hashchange (the whole "router").
  useEffect(() => {
    const onHash = () => {
      const h = currentHash();
      if (isFlagOn(flags, 'WEB-filter-resets-on-back') && h === '#/') {
        // SEEDED BUG WEB-filter-resets-on-back: when ON going back to the list resets the filters instead of keeping them
        setFilters(EMPTY_FILTERS);
      }
      setHash(h);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [flags]);

  // The badge follows the cart; load it once per session.
  const cartVersion = useRef(0); // an answer older than the last cart change is dropped
  useEffect(() => {
    const v = ++cartVersion.current;
    if (session) api.getCart().then((c) => v === cartVersion.current && setCart(c)).catch(() => v === cartVersion.current && setCart(null));
    else setCart(null);
  }, [session]); // eslint-disable-line react-hooks/exhaustive-deps

  // The prices can change while the app is open: the cart and the checkout load
  // the cart again when they open (PRD §4.3). If that fails, the last one stays.
  useEffect(() => {
    if (!session || (hash !== '#/cart' && hash !== '#/checkout')) return;
    const v = cartVersion.current;
    api.getCart().then((c) => v === cartVersion.current && setCart(c)).catch(() => {});
  }, [session, hash]); // eslint-disable-line react-hooks/exhaustive-deps

  const onAuth = useCallback(
    (token: string, email: string) => {
      api.setToken(token);
      localStorage.setItem('tm-token', token);
      localStorage.setItem('tm-email', email);
      setSession({ email });
      window.location.hash = '#/';
    },
    [api],
  );

  // A request that fails with 401 sends the user to #/signin.
  const onUnauthorized = useCallback(() => {
    api.setToken(null);
    localStorage.removeItem('tm-token');
    localStorage.removeItem('tm-email');
    setSession(null);
    cartVersion.current++;
    setCart(null);
    if (window.location.hash !== '#/signin') window.location.hash = '#/signin';
  }, [api]);

  // The badge is refreshed after every cart change.
  const onCartChange = useCallback((c: Cart) => {
    cartVersion.current++;
    setCart(c);
  }, []);

  const dropOlderAnswers = useCallback(() => void cartVersion.current++, []);

  let screen = <p>Loading...</p>;
  if (hash === '#/signin') screen = <SignIn api={api} onAuth={onAuth} />;
  else if (hash.startsWith('#/product/'))
    screen = <Product api={api} flags={flags} id={hash.slice('#/product/'.length)} onCartChange={onCartChange} onUnauthorized={onUnauthorized} />;
  else if (hash === '#/cart')
    screen = <CartScreen api={api} flags={flags} cart={cart} onCartChange={onCartChange} dropOlderAnswers={dropOlderAnswers} onUnauthorized={onUnauthorized} />;
  else if (hash === '#/checkout')
    screen = <Checkout api={api} flags={flags} cart={cart} onCartChange={onCartChange} onUnauthorized={onUnauthorized} />;
  else if (hash.startsWith('#/order/')) screen = <Order api={api} id={hash.slice('#/order/'.length)} onUnauthorized={onUnauthorized} />;
  else screen = <Home api={api} flags={flags} filters={filters} setFilters={setFilters} />;

  return (
    <div>
      <header className="app-header">
        <a data-testid="nav-home-link" href="#/">TokenMart</a>
        <a data-testid="nav-cart-link" href="#/cart">
          Cart (<span data-testid="cart-badge">{cart ? cartBadgeCount(cart) : 0}</span>)
        </a>
        {session ? (
          <span data-testid="signed-in-email-text">{session.email}</span>
        ) : (
          <a data-testid="nav-signin-link" href="#/signin">Sign in</a>
        )}
        <span data-testid="build-id-text">{buildId}</span>
      </header>
      <main>{screen}</main>
    </div>
  );
}
