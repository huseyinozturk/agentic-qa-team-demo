// Root component: header, hash routing, session and cart state.
// The flags are loaded once at start (in main.tsx) and passed down; no web flag
// is used yet (phase 2C adds them).
import { useCallback, useEffect, useState } from 'react';
import type { Api, Cart } from './api.ts';
import { cartBadgeCount } from './format.ts';
import SignIn from './screens/SignIn.tsx';
import Home from './screens/Home.tsx';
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

  // Re-render on hashchange (the whole "router").
  useEffect(() => {
    const onHash = () => setHash(currentHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // The badge follows the cart; load it once per session.
  useEffect(() => {
    if (session) api.getCart().then(setCart).catch(() => setCart(null));
    else setCart(null);
  }, [session]); // eslint-disable-line react-hooks/exhaustive-deps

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
    setCart(null);
    if (window.location.hash !== '#/signin') window.location.hash = '#/signin';
  }, [api]);

  // The badge is refreshed after every cart change.
  const onCartChange = useCallback((c: Cart) => setCart(c), []);

  let screen = <p>Loading...</p>;
  if (hash === '#/signin') screen = <SignIn api={api} onAuth={onAuth} />;
  else if (hash.startsWith('#/product/')) screen = <Product api={api} id={hash.slice('#/product/'.length)} onCartChange={onCartChange} onUnauthorized={onUnauthorized} />;
  else if (hash === '#/cart') screen = <CartScreen api={api} cart={cart} onCartChange={onCartChange} onUnauthorized={onUnauthorized} />;
  else if (hash === '#/checkout') screen = <Checkout api={api} cart={cart} onCartChange={onCartChange} onUnauthorized={onUnauthorized} />;
  else if (hash.startsWith('#/order/')) screen = <Order api={api} id={hash.slice('#/order/'.length)} onUnauthorized={onUnauthorized} />;
  else screen = <Home api={api} />;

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
