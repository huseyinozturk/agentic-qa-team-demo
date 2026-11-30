# Web e2e specs (Playwright)

Six Playwright specs, one per case, for the TokenMart web app. They run against
a live stack: backend + payment service + `vite preview` of the web build.

## Run them

```bash
node control/cli.ts stack start                                     # be=4010 payment=4021 web=5173
npx playwright test e2e/web/cart-002-totals-and-campaign.spec.ts --config e2e/web/playwright.config.ts
node control/cli.ts stack stop
```

Or through the team's runner (one record per case in `runs.jsonl`):

```bash
node runner/src/cli.ts run --surface web --mode live --suite regression --save-recording rec.json
node runner/src/cli.ts run --surface web --mode recorded --suite regression --recording rec.json
```

## Header format (first four lines of every spec)

```ts
// case: cart-002
// tickets: [TM-104, TM-105]
// name: Cart totals, campaign code and expired code
// tags: [regression]
```

A spec for a case without a ticket says `// tickets: [none]`.

The file name must start with the case id. `smoke` and `critical` tags need the
owner's approval in `e2e/smoke-allowlist.json`, so all specs here are
`regression` only.

## Rules (checked by `node runner/src/cli.ts lint --surface web`)

- Every element is addressed with `page.getByTestId('...')`, and every id must
  exist in `web/src` (dynamic ids match their template prefix).
- No `test.skip`, `test.fixme`, `.only(`, `page.waitForTimeout`, `page.pause`:
  wait with assertions (`expect(...).toHaveText(...)`), never with sleeps.
- Never call an `/admin/` address from a spec (the reset, the flags, the
  config, the sync); that is the environment's job. The lint refuses it. Each spec uses its own `uniqueEmail()` user.

## API calls

An API spec opens no page. `support.ts` has the two helpers it needs:

```ts
const token = await apiSignIn(uniqueEmail());                       // one customer
const added = await apiCall('POST', '/cart/items', { token, body: { productId: 'p-1003', qty: 1 } });
expect(added.status).toBe(200);
```

`apiCall` returns `{ status, body }` for every status, so a refusal is checked
like any other answer. What each address must answer is in the API
specification. The request bodies:

| Request | Body | Token |
| --- | --- | --- |
| `POST /otp/request` | `{ email }` | no |
| `POST /otp/verify` | `{ email, code }` (read the code with `readCodes(email)`) | no |
| `GET /cart`, `DELETE /cart/items/<productId>` | none | yes |
| `POST /cart/items` | `{ productId, qty }` | yes |
| `POST /cart/campaign` | `{ code }` | yes |
| `POST /checkout` | `{ paymentMethod }`, for example `"card"` | yes |
| `GET /orders/<id>` | none | yes |
| `POST /webhooks/payment` | `{ eventId, orderId, amountCents }` | no |

`GET /categories`, `GET /products` and `GET /products/<id>` need no token. A
category has an `id` and a `name` (`garden`, `Garden`); the app sends the id. A
cart answer is `{ cart }`, a checkout answer is `{ order }`, `GET /orders/<id>`
is the order itself, and an error is `{ error: '<code>' }`.

## Shared services

The specs share the payment, sellers and shipping services with every other
run. A spec changes a payment or shipping mode only through `withPaymentMode`
or `withShippingMode` from `support.ts`, which restore the mode they found; the
lint refuses a direct `setPaymentMode(...)` / `setShippingMode(...)` call and a
wrapper around `'none'`. `withSellersMode(mode, fn)` follows
the same rules. `withPaymentUnreachable(fn)`, `withShippingUnreachable(fn)` and
`withSellersUnreachable(fn)` run `fn` while the backend cannot reach that
service and then restore its address. `syncCatalog()` runs the catalog sync and
returns `{ status, body }`; `setProductPrice(id, cents)` changes one catalog
price until the reset before the next spec. What each mode does, the example data and the other
environment facts are in the team's `test-environment` skill.
