# Phase 3B: shipping (mock service, shipments and tracking in orders)

**Goal:** a fourth mock service, the **shipping carrier**. A paid order gets a shipment and a tracking code; the order shows the carrier's status; the carrier can fail in six ways. The web order page shows the tracking line. **No shipping fee**: cart totals do not change in this phase (every earlier test depends on them).
**Read first:** README rules, brief sections 5.2, 9. Phases 0 to 3A must be done (read `integrations/payment/server.ts`, `integrations/sellers/server.ts`, `be/checkout.ts` and `control/stack.ts` first: this phase follows their style).
**Done when:** `./gates/run.sh 3b` prints `GATE PASSED: phase 3b`, and gates 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 still pass.
No new dependencies.

## Task 1: the shipping service (`integrations/shipping/server.ts`)
Plain Node `http`, listens on `127.0.0.1:$PORT` (default `4023`), state in memory.

| Variable | Default | Meaning |
|---|---|---|
| `SHIPPING_HOLD_MS` | `10000` | how long `create-timeout` holds a request before answering 504 |

| Endpoint | Behaviour |
|---|---|
| `GET /health` | 200 `{ ok: true }` (also in mode `outage`) |
| `POST /shipments` `{ orderId, address }` | creates a shipment: 200 `{ trackingCode, status: "created" }`. `trackingCode` looks like `TRK-<random 4 hex>-<number>` (a random part per process start, then 1, 2, 3, ...; the gate only checks `^TRK-[A-Za-z0-9-]+$`). **Idempotent per `orderId`:** a second call for the same order returns the same shipment. |
| `GET /shipments/:code` | 200 `{ trackingCode, orderId, status, events: [ { at, status } ] }` (`events` starts with `created`, one entry per status change); unknown code: 404 `{ error: "not_found" }` |
| `POST /admin/advance` | moves **every** shipment one scan forward (rules below). 200 `{ advanced: <number of shipments> }`. **Nothing moves by itself or by the clock.** |
| `GET /admin/state` | 200 `{ mode, shipments: <count> }` |
| `POST /admin/mode` `{ mode }` | unknown mode: 400 `{ error: "unknown_mode" }`; else 200 `{ mode }` |
| `POST /admin/reset` | mode back to `none`, **forget all shipments**, restart the tracking counter, 200 |

**One scan forward (`/admin/advance`), mode `none`:** `created` -> `in_transit` -> `delivered`; `delivered` stays `delivered`; `lost` stays `lost`. Each change appends an event.

Modes: `none` (default), `delayed-scans`, `lost-package`, `tracking-regression`, `address-rejected`, `create-timeout`, `outage`.
- `delayed-scans`: `/admin/advance` changes nothing (answers 200 `{ advanced: 0 }`). Back in `none`, scans work again from where the shipment is.
- `lost-package`: `created` -> `in_transit` as usual, but the next scan makes it `lost` (final).
- `tracking-regression`: `created` -> `in_transit` as usual, but the next scan sets it **back to `created`** (an event is appended).
- `address-rejected`: `POST /shipments` answers 422 `{ error: "address_rejected" }`.
- `create-timeout`: `POST /shipments` waits `SHIPPING_HOLD_MS`, then answers 504 `{ error: "timeout" }`.
- `outage`: every endpoint except `/health` answers 503 `{ error: "unavailable" }`.

Check by hand with a small Node script. Own tests: `integrations/shipping/test/shipping.test.ts`, at least **6**.

## Task 2: the backend creates and follows shipments
Configuration: `SHIPPING_URL` (default `http://127.0.0.1:4023`); `POST /admin/config` now also accepts `shippingUrl` and `shippingClientTimeoutMs` (default `2000`).

**Storage:** a **new table** `shipments (orderId INTEGER PRIMARY KEY, trackingCode TEXT, status TEXT, error TEXT)`, created with `CREATE TABLE IF NOT EXISTS` like the others. Do **not** add columns to existing tables (old database files must keep working). Add the table to the reset list.

**Creating (inside `POST /checkout`, after the order became `paid`):**
1. Call `POST <shippingUrl>/shipments` with `{ orderId: "o-<n>", address: { line1: "1 Example Street", city: "Sample Town", postalCode: "12345", country: "US" } }` (a fixed fake address; the shop has no address form), timeout `shippingClientTimeoutMs`.
2. 200 -> store `trackingCode` and status `created`. 422 -> store `error = "address_rejected"`. Timeout -> `"shipping_timeout"`. Anything else (503, other status, cannot connect) -> `"shipping_unavailable"`.
3. **A shipping problem never fails the checkout**: the answer is still 200 with the order `paid`. Orders that are not `paid` (declined, timeout, requires_action) **never** call the carrier.

**The order JSON** (`POST /checkout` answer and `GET /orders/:id`) gets two more keys:
```json
{ "id": "o-3", "status": "paid", "totalCents": 1083, "paidCents": 1083, "lines": [ ... ],
  "shipment": { "trackingCode": "TRK-1a2b-1", "status": "in_transit" },
  "shipmentError": null }
```
`shipment` is `null` when there is none (then `shipmentError` is the code, or `null` for unpaid orders).

**Following (inside `GET /orders/:id`):** if the order has a tracking code, ask `GET <shippingUrl>/shipments/<code>` (same timeout) and update the stored status with this rule: statuses rank `created` (0) < `in_transit` (1) < `delivered` (2); a reported status with a **higher rank** is applied; `lost` is applied from `created` or `in_transit`; a **lower or equal** rank is **ignored** (the stored status stays); `delivered` and `lost` are final. If the carrier cannot be reached, return the stored status.
*(SEEDED BUG `BE-tracking-accepts-regression`: when ON the rule is skipped and whatever the carrier reports is stored and shown, so a backwards status appears.)* Keep the correct code next to the bug, with the comment `// SEEDED BUG BE-tracking-accepts-regression: <what is wrong>`, guarded by `isOn('BE-tracking-accepts-regression')`.

Add `BE-tracking-accepts-regression` to `bugs/registry.yaml` (kind `bug`, surface `be`, `expected_failure_class: app`, severity `medium`, one-line summary, `caught_by_cases: []`).
Own tests: at least **6** in `be/test/shipping.test.ts` (start the real shipping and payment services on free ports).
Check: `./gates/run.sh 1c` and `3a` still pass (they run without a shipping service: checkout must not care).

## Task 3: scenarios, stack, runner
- `control/scenario.ts`: `integrations.shipping.mode` must be one of the seven shipping modes. Error text names the integration and the value (`integrations.shipping.mode "banana" is not a shipping mode`). Own tests: at least **2**.
- `control/stack.ts`: also start the shipping service (`SHIPPING_PORT`, default 4023), give the backend `SHIPPING_URL`, list `ports.shipping` and the pid in `stack status`, log to `$MOCK_STATE_DIR/logs/shipping.log`, apply the scenario's `integrations.shipping.mode` together with the other modes (before the catalog sync). `stack stop` stops it too. Own tests: at least **2** more in `control/test/stack.test.ts`.
- `runner/src/webrun.ts`: pass `SHIPPING_URL=http://127.0.0.1:$SHIPPING_PORT` (default port 4023) to Playwright, like `PAYMENT_URL`.

## Task 4: the web order page and one new spec
- Order screen: `<p data-testid="order-tracking-text">`. With a shipment: `Tracking: <code> (<status>)` where the status is written with a **space**: `created`, `in transit`, `delivered`, `lost`. Without one: `Tracking: not available`.
- `e2e/web/support.ts`: export `SHIPPING_URL` (`process.env.SHIPPING_URL ?? 'http://127.0.0.1:4023'`) and `export async function advanceShipments(): Promise<void>` (POST `${SHIPPING_URL}/admin/advance`).
- New spec `e2e/web/checkout-004-tracking.spec.ts` (header rules as before: case `checkout-004`, a real `TM-` ticket, tags `[regression]`): sign in, add one Desk Lamp, checkout, pay: the order page shows `order-tracking-text` matching `/^Tracking: TRK-[A-Za-z0-9-]+ \(created\)$/`. Then `advanceShipments()` and `page.reload()`: the text now ends with `(in transit)`.
- Check by hand with the stack, then `./gates/run.sh 2c` (every earlier web behaviour must stay the same).

## Task 5: documents
Add true statements (keep the `§n.m` numbering consistent and the three documents in agreement):
- `prd.md`: a paid order gets a tracking code; the order page shows the tracking code and the current status (`created`, `in transit`, `delivered`, `lost`); a problem with the carrier never stops an order from being paid.
- `api-spec.md`: after payment the backend asks the carrier for a shipment; the order has `shipment` and `shipmentError`; the status shown **only moves forward** (a backwards status from the carrier is ignored); `delivered` and `lost` are final; unpaid orders never get a shipment; a carrier error never fails a checkout.
- `design-notes.md`: the order screen shows "Tracking: <code> (<status>)" with the status in words; "Tracking: not available" when there is no shipment.
Add a heading `Phase 3B` to `docs/mock-project-decisions.md` (including why there is no shipping fee). Update `bugs/README.md` (the new bug, the shipping modes, the `integrations.shipping` block).

## Task 6: run everything
```bash
./gates/run.sh 3b        # several minutes (browser)
./gates/run.sh 3a
./gates/run.sh 2c
./gates/run.sh 2b
./gates/run.sh 2a
./gates/run.sh 1c
./gates/run.sh 1b
./gates/run.sh 1a
./gates/run.sh 0
npm test
./scripts/privacy-check.sh
```

## Do not
- Do not add a shipping fee or change any total.
- Do not let a carrier problem fail or delay a checkout beyond `shippingClientTimeoutMs`.
- Do not add columns to existing tables.
- Do not move shipments by the clock: only `POST /admin/advance` moves them.
- Do not edit `gates/` or `.claude/`.

Write the report in the format from the README. Say which behaviours you saw in a real browser.
