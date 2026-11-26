---
name: test-environment
description: Use when a Playwright spec must reach the TokenMart app or prepare its shared services (stack, sign-in, payment or shipping mode, example data, run lock); not for reading past results.
---

# TokenMart test environment

Run every command from the workspace root. The ports are in
`app-facts/urls.json` and exported by `e2e/web/support.ts`.

## Looking around

This Claude Code version has no Glob or Grep tool. To list or search, run one
read-only command per Bash call: `ls`, `cat`, `head`, `tail`, `wc`, `grep`. Do
not use `find`; it can delete files.

## Services and ports

| Service | URL |
| --- | --- |
| web (vite preview) | `http://127.0.0.1:5173` |
| api (backend) | `http://127.0.0.1:4010` |
| payment | `http://127.0.0.1:4021` |
| sellers | `http://127.0.0.1:4022` |
| shipping | `http://127.0.0.1:4023` |

The chain is web -> api -> the three integration services. They are already
running when a role runs: no role starts, stops or restarts them, and the
workspace has no command for it. If a service is down, report it as an
environment fact.

## Sign in and seed a user

`e2e/web/support.ts` is the shared helper file:

- `signIn(page, email)` goes to `/#/signin`, fills `email-input`, clicks
  `send-code-button`, fills `code-input` with the fixed mock code `123456`,
  clicks `verify-code-button` and waits for `signed-in-email-text` to show the
  address (`e2e/web/support.ts`).
- `uniqueEmail(prefix)` returns a fresh `<prefix>-<time>-<random>@example.test`,
  so every spec gets its own user (`e2e/web/support.ts`).
- `addToCartViaUi(page, productId, qty)` opens `/#/product/<id>`, fills
  `quantity-input`, clicks `add-to-cart-button` and expects `/#/cart`
  (`e2e/web/support.ts`).

## Payment modes

The provider's modes are `MODES` in `integrations/payment/server.ts`;
`PAYMENT_MODES` in `e2e/web/support.ts` mirrors the same eight names:
`none`, `decline`, `timeout`, `duplicate-webhook`, `delayed-webhook`,
`three-ds-required`, `refund-fails`, `injected-memo`.

A spec changes the mode only through `withPaymentMode(mode, fn)`
(`e2e/web/support.ts`). It reads the current mode from `GET /admin/state`,
sets the requested one, and restores the mode it found in `finally`, even when
`fn` throws and even when the previous mode was not `none`. An unknown name is
refused before any request. The web lint refuses a direct `setPaymentMode(...)`
call in a spec (`runner/src/weblint.ts`), so never leave the provider in a
different mode.

The modes in `inputs/environment.json` are the environment in effect for the
run, not leftovers from an earlier one: never switch a mode back to `none` in
a spec. `withPaymentMode` is only for a case whose subject is that payment
outcome (for example a declined payment); otherwise run under the mode that is
in effect and report the failure. The web lint refuses
`withPaymentMode('none', ...)` for this reason.

## Shipping modes

The carrier's modes are `MODES` in `integrations/shipping/server.ts`;
`SHIPPING_MODES` in `e2e/web/support.ts` mirrors the same seven names:
`none`, `delayed-scans`, `lost-package`, `tracking-regression`,
`address-rejected`, `create-timeout`, `outage`. A spec changes the mode only
through `withShippingMode(mode, fn)`, which reads `GET /admin/state` and
restores the mode it found in `finally`, even when `fn` throws and even when
the previous mode was not `none`; an unknown name is refused before any
request. `address-rejected`, `create-timeout` and `outage` leave the paid order
without a shipment, so the order page shows "Tracking: not available" (PRD
§7.4). The web lint refuses a direct `setShippingMode(...)` call and
`withShippingMode('none', ...)`.

## Sellers and shipping

Both stubs have switchable modes, set with `POST /admin/mode` and reset with
`POST /admin/reset`; the mode request carries `{ "mode": "..." }`:

- sellers: `none`, `stale-feed`, `malformed-record`, `wrong-currency`,
  `duplicate-sku`, `injected-description`, `outage`
  (`integrations/sellers/server.ts`).
- shipping: `none`, `delayed-scans`, `lost-package`, `tracking-regression`,
  `address-rejected`, `create-timeout`, `outage`
  (`integrations/shipping/server.ts`). Only `POST /admin/advance` moves a
  shipment; nothing moves by itself (`integrations/shipping/server.ts`).

The modes in effect are listed in `inputs/environment.json`. Shipping uses
`withShippingMode` above; `e2e/web/support.ts` has no wrapper for sellers, so a
spec has **no supported way** to set or restore a sellers mode. Do not switch
it from a spec; run under the mode that is in effect. `advanceShipments()` in
`e2e/web/support.ts` advances scans without touching the mode.

## Example data

`inputs/designs/product.md` D4/D5 (source `mock-tools/designs/product.md`):

- Pocket Compass has product id `p-2001`, is imported from the Acme Outdoor
  feed, and its page says "Sold by Acme Outdoor" and "USD 12.50".
- Trail Backpack has product id `p-1001`, is the shop's own product, and its
  page says "Sold by TokenMart".
- D5: a product page opens directly at `#/product/<product id>`, for example
  `page.goto('/#/product/p-2001')`.

## inputs/environment.json

It holds `services`, one entry per integration (`payment`, `sellers`,
`shipping`) with `name`, `health` (`up`) and `mode` (or
`none`), plus a `note`. It shows the service state at the time of the run;
it does not say which defect is present.

## Run lock

One device, one driver: a live run takes `docs/qa-team/run.lock` before the
first spec and releases it after the batch (`runner/src/webrun.ts`,
`runner/src/lock.ts`).

- `node runner/src/cli.ts lock status` prints `free`, or `held by <owner>
  since <time> (pid <n>)`; a lock older than six hours whose pid is gone is
  marked `STALE` (`runner/src/lock.ts`, `runner/src/cli.ts`).
- `lock acquire <owner>` is refused while any lock exists; `lock release
  <owner>` releases only that owner's lock (`runner/src/lock.ts`).

## Before a suite

- `node runner/src/cli.ts lock status` to see whether a run is already active.
- `node runner/src/cli.ts lint --surface web` checks the four-line spec header,
  every `getByTestId` against the app ids, and the payment mode literals
  (`runner/src/weblint.ts`).
- Tests never use fixed sleeps. The lint refuses `page.waitForTimeout` and
  `page.pause`; wait with an assertion instead
  (`runner/src/weblint.ts`, `e2e/web/README.md`).
- A spec never calls `/admin/reset` and never sets backend flags; that is the
  environment's job, not a spec's (`e2e/web/README.md`).
- In a live run each live spec starts from fresh example data: the runner
  resets the backend before every spec (`runner/src/webrun.ts`).
