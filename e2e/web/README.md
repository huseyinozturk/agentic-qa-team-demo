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

The file name must start with the case id. `smoke` and `critical` tags need the
owner's approval in `e2e/smoke-allowlist.json`, so all specs here are
`regression` only.

## Rules (checked by `node runner/src/cli.ts lint --surface web`)

- Every element is addressed with `page.getByTestId('...')`, and every id must
  exist in `web/src` (dynamic ids match their template prefix).
- No `test.skip`, `test.fixme`, `.only(`, `page.waitForTimeout`, `page.pause`:
  wait with assertions (`expect(...).toHaveText(...)`), never with sleeps.
- Never call `/admin/reset` and never set backend flags from a spec; that is
  the environment's job. Each spec uses its own `uniqueEmail()` user.

## Shared services

The specs share the payment, sellers and shipping services with every other
run. A spec changes a payment or shipping mode only through `withPaymentMode`
or `withShippingMode` from `support.ts`, which restore the mode they found; the
lint refuses a direct `setPaymentMode(...)` / `setShippingMode(...)` call and a
wrapper around `'none'`. What each mode does, the example data and the other
environment facts are in the team's `test-environment` skill.
