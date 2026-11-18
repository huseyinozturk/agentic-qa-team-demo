# Phase 2A: the web app (Vite + React), its API client, flags and test ids

**Goal:** a small web shop (TokenMart) that talks to the backend from phase 1. No seeded web bugs yet (that is phase 2C) and no browser tests yet (phase 2B). This phase builds a **clean, correct** web app that is easy to test.
**Read first:** README rules, brief sections 4 and 7. Phases 0 to 1C must be done.
**Done when:** `./gates/run.sh 2a` prints `GATE PASSED: phase 2a`, and the earlier gates (1c, 1b, 1a, 0) still pass.

**New dependencies are allowed in this phase, inside `web/` only:** `vite`, `@vitejs/plugin-react`, `react`, `react-dom`, `typescript`, `@types/react`, `@types/react-dom`. Nothing else (no router, no UI kit, no state library, no CSS framework, no test library). Run `npm install` inside `web/`.

## Files (create exactly these)
```
web/package.json          scripts: dev, build, preview, typecheck
web/tsconfig.json
web/vite.config.ts        react plugin, port 5173
web/index.html            <title>TokenMart</title> and <div id="root"></div>
web/src/main.tsx          entry: reads config, creates the API client, loads flags, renders <App/>
web/src/App.tsx           header, hash router, the screens
web/src/screens/*.tsx     one file per screen: SignIn, Home, Product, Cart, Checkout, Order
web/src/api.ts            API client (NO React, NO browser code)
web/src/format.ts         pure helpers (NO React, NO browser code)
web/src/flags.ts          feature flags (NO React, NO browser code)
web/src/styles.css        plain CSS, small
web/test/*.test.ts        your own tests (run by Node)
```
`web/dist/` is build output: add `web/dist/` to the root `.gitignore`.

## Rules for `api.ts`, `format.ts`, `flags.ts` (the gate imports them from Node)
- Plain TypeScript. **No JSX, no `import React`, no `import.meta.env`, no `localStorage`, no `document`/`window`.** Configuration is passed in as arguments.
- Relative imports use the file extension: `import { x } from './format.ts'`. In `tsconfig.json` set `"allowImportingTsExtensions": true` and `"noEmit": true`.
- They must work with Node's built-in `fetch`.

## `web/src/api.ts` (exact contract)
```ts
export class ApiError extends Error { status: number; code: string }   // thrown for every non-2xx answer; code = body.error
export function createApi(baseUrl: string): {
  getToken(): string | null; setToken(t: string | null): void;
  categories(): Promise<{ id: string; name: string }[]>;
  listProducts(p?: { category?: string; q?: string; inStockOnly?: boolean; minPriceCents?: number; maxPriceCents?: number; page?: number; pageSize?: number }): Promise<{ items: Product[]; total: number; page: number; pageSize: number }>;
  getProduct(id: string): Promise<Product>;
  requestCode(email: string): Promise<void>;
  verifyCode(email: string, code: string): Promise<string>;              // returns the token AND stores it with setToken
  getCart(): Promise<Cart>;
  addToCart(productId: string, qty: number): Promise<Cart>;
  removeFromCart(productId: string): Promise<Cart>;
  applyCampaign(code: string): Promise<Cart>;
  checkout(paymentMethod: string): Promise<Order>;
  getOrder(id: string): Promise<Order>;
  getFlags(): Promise<Record<string, boolean>>;
}
```
The backend answers `{ cart }` or `{ order }` wrappers: unwrap them. Send `Authorization: Bearer <token>` when a token is set. Skip `undefined` query parameters. Types `Product`, `Cart`, `Order` follow the backend's JSON (see `be/openapi.yaml`, `be/cart.ts`, `be/checkout.ts`).

## `web/src/format.ts`
- `formatCents(cents: number): string` -> `"USD 10.83"` (always two decimals, no thousands separator, integer maths only: `1083` -> `USD 10.83`, `5` -> `USD 0.05`, `100000` -> `USD 1000.00`).
- `cartBadgeCount(cart: { lines: { qty: number }[] }): number` -> the sum of the quantities.
- `pageCount(total: number, pageSize: number): number` -> `Math.ceil(total / pageSize)`, at least 1.

## `web/src/flags.ts`
- `loadFlags(api): Promise<Record<string, boolean>>` -> `api.getFlags()`; if the backend cannot be reached, return `{}` (never throw).
- `isFlagOn(flags, id): boolean` -> `false` for unknown ids.
The app loads the flags once at start (in `main.tsx`) and passes them down. No web flag is used yet; phase 2C adds them.

## Backend change: CORS (needed because the browser app runs on another port)
In `be/server.ts` add, to **every** response: `Access-Control-Allow-Origin: *`; answer `OPTIONS` requests with status `204` and `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`, `Access-Control-Allow-Headers: authorization, content-type`. Add one test to `be/test/`. Do not change anything else in the backend.

## The screens (hash routes; no router library)
Parse `location.hash`: `#/` home, `#/product/<id>`, `#/cart`, `#/checkout`, `#/order/<id>`, `#/signin`. Re-render on `hashchange`. The token is kept in `localStorage` under the key `tm-token` (do this in `main.tsx`/`App.tsx`, not in `api.ts`). A request that fails with 401 sends the user to `#/signin`.

**Rule for every `<button>`, `<input>`, `<select>`, `<textarea>` and `<a>`:** `data-testid` is the **first attribute**, for example `<button data-testid="pay-button" onClick={...}>`. Test ids are kebab-case. This is checked by the gate (read `gates/phase-2a.test.ts`, it lists every required id).

**Dynamic test ids** (the four with `<id>` above) must be written exactly in this JSX form, because the gate looks for it:
```tsx
<a data-testid={`product-card-${p.id}`} href={`#/product/${p.id}`}>...</a>
<button data-testid={`cart-line-remove-${line.productId}`} onClick={...}>Remove</button>
```

**Header (all screens):** link `nav-home-link` ("TokenMart"), link `nav-cart-link` ("Cart") containing `cart-badge` (a `<span>` with the number of units in the cart; show `0` when empty or signed out), when signed out a link `nav-signin-link` ("Sign in"), when signed in `signed-in-email-text` (the e-mail), and `build-id-text` showing `import.meta.env.VITE_BUILD_ID ?? "dev"`. The badge is refreshed after every cart change.

**Sign in (`#/signin`):** `email-input`, `send-code-button` ("Send code"), then `code-input`, `verify-code-button` ("Verify"), and `signin-error-text` showing "Invalid code" after a 401. On success go to `#/`.

**Home (`#/`):** `search-input` (search runs after 300 ms of no typing), `category-select` (first option "All categories", then the categories), `in-stock-checkbox` ("In stock only"), `min-price-input`, `max-price-input` (in whole currency units, converted to cents), `product-list` (a `<div>`, not interactive), one card per product with a **dynamic** test id `product-card-<id>` (an `<a>` to the product page showing the name, `formatCents(price)` and "In stock" or "Out of stock"), `page-prev-button` ("Previous"), `page-next-button` ("Next") disabled at the ends, `page-indicator-text` ("Page 1 of 4", using `pageCount`). Page size 10. A failed load shows `list-error-text` ("Could not load products").

**Product (`#/product/<id>`):** `product-name-text`, `product-price-text` (`formatCents`), `product-stock-text` ("5 in stock"), `quantity-input` (number, default 1), `add-to-cart-button` ("Add to cart"; disabled when stock is 0), `add-to-cart-error-text` (409 -> "Not enough stock", 400 `quantity_limit` -> "At most 10 units per product"), `back-to-list-link` ("Back to products"). A successful add goes to `#/cart`.

**Cart (`#/cart`):** when empty: `cart-empty-text` ("Your cart is empty"). Otherwise for each line a container `<div>` with the dynamic test id `cart-line-<productId>` (not interactive), a `<span>` with `cart-line-qty-<productId>` for the quantity, and a button with `cart-line-remove-<productId>` ("Remove"). Totals: `cart-subtotal-text` ("Subtotal USD 10.00"), `cart-discount-text` ("Discount USD 0.00"), `cart-tax-text` ("Tax USD 0.83"), `cart-total-text` ("Total USD 10.83"). Campaign: `campaign-input`, `apply-campaign-button` ("Apply"), `campaign-error-text` (400 -> "This campaign has expired", 404 -> "Unknown campaign code"). `go-to-checkout-button` ("Checkout").

**Checkout (`#/checkout`):** `checkout-total-text` ("Total USD 10.83"), `payment-method-select` (one option `card`), `pay-button` ("Pay now"), `checkout-error-text`. After `checkout()`: status `paid` -> go to `#/order/<id>`; `payment_declined` -> stay, show "Payment declined"; `payment_timeout` -> "Payment timed out, please try again"; `requires_action` -> "Extra verification required".

**Order (`#/order/<id>`):** `order-status-text` ("Status: paid"), `order-total-text` ("Total USD 10.83"), `order-paid-text` ("Paid USD 10.83", from `paidCents`), `continue-shopping-link` ("Continue shopping").

Keep the CSS small and plain. Looks do not matter; stable texts and test ids do.

## Tasks (in order, with a small check after each)
1. `web/` skeleton: `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `src/main.tsx` with an `<App/>` that renders "TokenMart". Run `npm install`, then `npm run build`. Check: `web/dist/index.html` exists.
2. `src/format.ts` and `src/flags.ts`, with your own tests in `web/test/format.test.ts`, `flags.test.ts`.
3. `src/api.ts` with `ApiError`, `createApi`. Check by hand against a running backend (`node be/server.ts`). Own tests in `web/test/api.test.ts` that start the backend on a free port (see how `gates/lib.ts` does it, but write your own small helper in `web/test/`).
4. Backend CORS change and its test.
5. The screens, one at a time, in this order: header + routing, Sign in, Home, Product, Cart, Checkout, Order. After each: `npm run typecheck`.
6. Extend the root `package.json` `test` script so `npm test` also runs `web/test/*.test.ts`. At least **8** tests in `web/test/`.
7. Try the app yourself: start the backend (`node be/server.ts`), the payment service (`node integrations/payment/server.ts`), and the web app (`npm run dev` in `web/`), and walk through: sign in with code `123456`, find "Desk Lamp", add it, apply `SAVE10`, pay. Write what you saw in the report (you have no browser tool, so say honestly which parts you could only check by reading the code or with the API client).
8. Run `./gates/run.sh 2a`, then `1c`, `1b`, `1a`, `0`, `npm test`, `./scripts/privacy-check.sh`.

## Do not
- Do not add libraries beyond the list at the top.
- Do not hard-code `http://127.0.0.1:4010` anywhere except the default in `main.tsx` (`import.meta.env.VITE_API_URL ?? "http://127.0.0.1:4010"`).
- Do not add seeded web bugs, and do not write browser tests.
- Do not edit `gates/` or `.claude/`.

Write the report in the format from the README.
