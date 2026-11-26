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
  the scenario's job. In a live run the runner resets the backend before each
  spec, so each live spec starts from fresh example data. Each spec uses its
  own `uniqueEmail()` user, and a spec that changes the payment or shipping
  mode restores it in `finally`.

## Payment modes

The payment service starts in `none` and accepts exactly these modes
(`PAYMENT_MODES` in `support.ts`, mirrored by `MODES` in the service):

| Mode | What it does |
|---|---|
| `none` | No failure: each payment is approved once and sends one webhook. |
| `decline` | Every payment is declined (HTTP 402, `card_declined`). |
| `timeout` | The payment request is held for `PAYMENT_HOLD_MS` (10 s default), then answered 504. |
| `duplicate-webhook` | The payment is approved and the same webhook event id is sent twice. |
| `delayed-webhook` | The payment is approved and its webhook arrives after `WEBHOOK_DELAY_MS` (2 s default). |
| `three-ds-required` | The payment answers `requires_action` instead of approving. |
| `refund-fails` | Payments approve, but every refund is refused (HTTP 502). |
| `injected-memo` | The payment is approved, and the webhook `memo` carries the planted fake text. |

Change the mode with the wrapper, never by hand:

```ts
import { withPaymentMode } from './support.ts';

await withPaymentMode('decline', async () => {
  // ... the scenario, with the provider in decline mode ...
});
```

`withPaymentMode` reads the current mode, sets the requested one, runs the
function, and restores the mode it found in `finally` - even when the body
throws, and even when the mode before was not `none`. An unknown name is
refused before any request, and the error lists the valid names.
`setPaymentMode(mode)` still exists for one-off changes and refuses unknown
names the same way, but a spec must not call it directly (the lint checks this).

**A spec that changes shared service state restores it; never leave the provider
in another mode.**

**A spec must not neutralise the payment mode in effect.** Never wrap a spec in
`withPaymentMode('none')` to get back to normal; `withPaymentMode` is only for a
case whose subject is that payment outcome (for example a declined payment), so
otherwise run under the mode in effect and report the failure.

## Shipping modes

The shipping carrier starts in `none` and accepts exactly these modes
(`SHIPPING_MODES` in `support.ts`, mirrored by `MODES` in the service):

| Mode | What it does |
|---|---|
| `none` | No failure: a paid order gets a shipment, and `POST /admin/advance` moves it `created` -> `in transit` -> `delivered`. |
| `delayed-scans` | The shipment is created, but a scan never moves it: it stays `created`. |
| `lost-package` | Scans move the shipment `created` -> `in transit` -> `lost`; `lost` is final. |
| `tracking-regression` | Scans move the shipment `created` -> `in transit` -> `created`, so the status goes backwards. |
| `address-rejected` | `POST /shipments` is refused with HTTP 422 (`address_rejected`); the order is still paid and gets no shipment. |
| `create-timeout` | `POST /shipments` is held for `SHIPPING_HOLD_MS` (10 s default) and then answered 504; the order is still paid and gets no shipment. |
| `outage` | Every carrier call except `/health` and the admin routes answers 503; the order is still paid and gets no shipment. |

Change the mode with the wrapper, never by hand:

```ts
import { withShippingMode } from './support.ts';

await withShippingMode('address-rejected', async () => {
  // ... the scenario, with the carrier rejecting the address ...
});
```

`withShippingMode` reads the current mode, sets the requested one, runs the
function, and restores the mode it found in `finally` - even when the body
throws, and even when the mode before was not `none`. An unknown name is
refused before any request, and the error lists the valid names.
`setShippingMode(mode)` still exists for one-off changes and refuses unknown
names the same way, but a spec must not call it directly (the lint checks this).

**`address-rejected`, `create-timeout` and `outage` are how a spec tests PRD
§7.4:** the order is still `paid`, it has no shipment, and the order page shows
`Tracking: not available`. The other modes leave a shipment in place, so the
page shows `Tracking: <code> (<status>)` instead.

**A spec that changes shared service state restores it; never leave the carrier
in another mode.**

**A spec must not neutralise the shipping mode in effect.** Never wrap a spec in
`withShippingMode('none')` to get back to normal; `withShippingMode` is only for
a case whose subject is that carrier outcome (for example an address rejection),
so otherwise run under the mode in effect and report the failure.
