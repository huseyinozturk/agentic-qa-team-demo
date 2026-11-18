# Phase 1B: the SQLite backend, its failure modes and its seeded bugs

**Goal:** a small REST backend (`node be/server.ts`) for the TokenMart shop, backed by a real SQLite file, with 6 seeded bugs and 2 failure modes that can be switched on and off at runtime.
**Read first:** README rules, brief sections 5.2, 5.3. Phases 0 and 1A must be done (the registry already has the 8 ids used here).
**Done when:** `./gates/run.sh 1b` prints `GATE PASSED: phase 1b`; `./gates/run.sh 0` and `./gates/run.sh 1a` still pass.

## Ground rules for the code
- Plain Node `http` module. SQLite through `import { DatabaseSync } from 'node:sqlite'` (built in, no install).
- **All money is integer cents.** Never use floating point for money.
- Rounding "half up" for a value `x` in cents: `Math.floor(x + 0.5)`.
- JSON in, JSON out. Errors are `{ "error": "<code>" }` with the status code given below.
- Files: `be/server.ts` (HTTP), `be/db.ts` (SQLite and seed), `be/flags.ts` (flags), `be/cart.ts` (cart maths), `be/openapi.yaml`. Keep each file under about 250 lines.

## Configuration (environment)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4010` | listen port (listen on `127.0.0.1`) |
| `BE_DB` | `.mock-state/be.sqlite` | database file (create the folder if needed) |
| `SLOW_SEARCH_MS` | `1500` | delay used by `MODE-slow-search` |
| `MOCK_STATE_DIR`, `SCENARIOS_DIR`, `BUGS_REGISTRY` | see README | used at start-up to read the active scenario |

## Seed data (created when the database is empty, and again after `POST /admin/reset`)
- **Categories** (id = name in lower case): `outdoor`, `garden`, `electronics`, `kitchen`, `books`.
- **Products:** at least **30**, at least 6 per category, ids `p-1001`, `p-1002`, ... (so ordering by id equals ordering by creation). These must exist exactly:
  - `p-1001` name `Trail Backpack`, category `outdoor`, `priceCents` 4990, `stock` 5
  - `p-1002` name `Camp Stove`, category `outdoor`, `priceCents` 3500, `stock` 20
  - `p-1003` name `Desk Lamp`, category `electronics`, `priceCents` 1000, `stock` 50
  - at least one product in `garden` (for example `Garden Trowel`)
  - product fields: `id, name, category, priceCents, stock, description, seller` (`seller` is `null` for the shop's own products; it is a string for third-party sellers later). Use the field name `seller`, not `sellerId`: the API document says `seller`.
- **Campaigns:** `SAVE10` (10 percent, valid until 2099-12-31) and `OLD20` (20 percent, valid until 2020-01-01, so expired).
- Tax rate: **8.25 percent**, applied to `subtotal - discount`.

## Endpoints
`GET /health` -> `{ "ok": true }` (no login needed). Every other endpoint except the ones marked *public* needs `Authorization: Bearer <token>`; without it: 401 `{ "error": "unauthorized" }`.

| Method and path | Request | Response |
|---|---|---|
| `POST /otp/request` *public* | `{ email }` | 200 `{ sent: true }` |
| `POST /otp/verify` *public* | `{ email, code }` | code is always `123456`. 200 `{ token }`; wrong code: 401 `{ error: "invalid_code" }`. A token is a random string stored in the database (sessions survive a restart). The first verify for an e-mail creates the user. |
| `GET /categories` *public* | | `{ items: [ { id, name } ] }` |
| `GET /products` *public* | query `category`, `q`, `inStockOnly` (`true` keeps only `stock > 0`), `minPriceCents`, `maxPriceCents`, `page` (default 1), `pageSize` (default 10, max 100) | `{ items, total, page, pageSize }`, ordered by `id` ascending. `q` matches the product name, case-insensitive, substring. `total` = number of matches. |
| `GET /products/:id` *public* | | the product, or 404 `{ error: "not_found" }` |
| `GET /cart` | | `{ cart }` |
| `POST /cart/items` | `{ productId, qty }` | `qty` must be a positive integer, else 400 `{ error: "invalid_quantity" }`; unknown product 404. Quantities add up per product. **If `existing qty + qty > 10`: 400 `{ error: "quantity_limit" }`** (checked first; at most 10 units of one product per cart). If `existing qty + qty > stock`: 409 `{ error: "insufficient_stock" }`. Otherwise 200 `{ cart }`. |
| `DELETE /cart/items/:productId` | | 200 `{ cart }` (the line is gone; no error if it was not there) |
| `POST /cart/campaign` | `{ code }` | unknown code: 404 `{ error: "campaign_unknown" }`; expired: 400 `{ error: "campaign_expired" }`; else 200 `{ cart }` with the campaign applied |
| `POST /admin/flags` *public* | `{ on: [ids], off: [ids] }` (both optional) | unknown id: 400 `{ error: "unknown_flag", id }`; else 200 `{ flags }` |
| `POST /admin/reset` *public* | | drop and re-seed the database, clear sessions and carts, flags go back to the scenario defaults. 200 `{ reset: true }` |
| `POST /admin/price` *public* | `{ productId, priceCents }` | update the product price. 200 `{ ok: true }` |
| `GET /flags` *public* | | `{ flags: { "<id>": true|false, ... } }` for **all 8** flag ids |
| `GET /admin/state` *public* | | `{ flags, scenario }` |

**Cart object:**
```json
{ "lines": [ { "productId": "p-1003", "qty": 1, "unitPriceCents": 1000, "lineCents": 1000 } ],
  "campaign": null,
  "subtotalCents": 1000, "discountCents": 0, "taxCents": 83, "totalCents": 1083 }
```
- `lineCents = unitPriceCents * qty`; `subtotalCents` = sum of lines.
- Campaign discount = `roundHalfUp(subtotalCents * percent / 100)`. It is recalculated whenever the lines change.
- `taxCents = roundHalfUp((subtotalCents - discountCents) * 0.0825)`; `totalCents = subtotalCents - discountCents + taxCents`.
- `unitPriceCents` is the **current** product price (read it from the products table when building the cart).
- A cart belongs to one user. It is stored in SQLite.

## Flags (all start `false`)
The 8 flag ids are exactly: `BE-pagination-off-by-one`, `BE-oversell-race`, `BE-stale-price`, `BE-campaign-expired-applied`, `BE-campaign-stacks-twice`, `BE-rounding-error`, `MODE-slow-search`, `MODE-error-category`.
At start-up: read `$MOCK_STATE_DIR/state.json`; if it names a scenario, read `$SCENARIOS_DIR/<name>/scenario.yaml` (use the functions from `control/` instead of parsing again) and turn on every id in `backend.modes` and `backend.bugs`.

| Flag | When ON, the backend does this wrong |
|---|---|
| `BE-pagination-off-by-one` | page 2 and later start one item too late: the item at index `(page-1)*pageSize` is skipped. Page 1 is correct. |
| `BE-oversell-race` | the stock check in `POST /cart/items` is skipped, so quantities above stock are accepted. |
| `BE-stale-price` | a cart line keeps the price it had **when the line was first added**, even after `POST /admin/price`. |
| `BE-campaign-expired-applied` | an expired campaign is accepted like a valid one (so `OLD20` gives 20 percent). |
| `BE-campaign-stacks-twice` | the discount is calculated twice (`SAVE10` on 10000 gives 2000, not 1000). |
| `BE-rounding-error` | tax is rounded **down** (floor) instead of half up. |
| `MODE-slow-search` | `GET /products` with a `q` takes at least `SLOW_SEARCH_MS` before answering (a normal answer, just late). |
| `MODE-error-category` | `GET /products?category=garden` answers 500 `{ error: "category_unavailable" }`. Other categories are fine. |

Write each bug as a **small, obvious `if (flags['...'])` branch** next to the correct code, with a comment `// SEEDED BUG <id>`. Never remove the correct code.

## Tasks (in order, with a small check after each)
0. **Align the documents and the registry with the real behaviour first.** Phase 1A wrote `mock-tools/docs/api-spec.md` and `bugs/registry.yaml` before the backend existed. The baseline documents must describe **exactly** what this backend does, so that any difference found later is a planted one. Make these edits now:
   - `api-spec.md` §2.2 (search): results are ordered by **product id ascending**; the default page size is **10**, the maximum **100** (not "ordered by name, 50 per page").
   - `api-spec.md` §2.1: the `GET /products` query parameters are `category`, `q`, `inStockOnly`, `minPriceCents`, `maxPriceCents`, `page`, `pageSize`.
   - `api-spec.md` §4.2: an expired campaign returns **HTTP 400** with `campaign_expired` (unknown code stays 404 `campaign_unknown`).
   - `api-spec.md` §3.2: adding more than 10 units of one product returns HTTP 400 with `quantity_limit`; insufficient stock returns HTTP 409 with `insufficient_stock` (add this sentence if it is missing).
   - `bugs/registry.yaml`: the summary of `BE-pagination-off-by-one` must say what the flag really does: *page 2 and later skip the first product of the page*.
   - Then read the three documents once more and check every sentence about the backend against the table in this file. Fix any other difference in the **document** (not in this file). Write each fix as one line in `docs/mock-project-decisions.md` under a heading `Phase 1B document alignment`.
   - Check: `node control/cli.ts registry validate` still passes and `./gates/run.sh 1a` still passes.
1. `be/db.ts`: open the database, create tables (`products`, `categories`, `campaigns`, `users`, `sessions`, `carts`, `cart_lines`), seed function, reset function. Check: a script that opens a temp DB and counts products.
2. `be/flags.ts`: the flag table, `isOn(id)`, `setFlags(on, off)`, `loadFromScenario()`. Check: unit test.
3. `be/cart.ts`: cart maths with the flags (`buildCart`, `addItem`, `removeItem`, `applyCampaign`). Check: unit tests for the numbers in the table above (10 x Desk Lamp = 10000; SAVE10 = 1000; tax of 1000 = 83).
4. `be/server.ts`: the endpoints. Start it and try each with the examples from the gate tests (`gates/phase-1b.test.ts` shows the exact requests and answers; **read it**).
5. `be/openapi.yaml`: OpenAPI 3.1 file (`openapi: 3.1.0`) describing at least `/products`, `/categories`, `/cart/items`, `/cart/campaign`. Hand-written is fine.
6. Own tests in `be/test/*.test.ts`: **at least 12 tests** (each flag on and off, cart maths, persistence). Extend the root `package.json` `test` script so `npm test` also runs `be/test/*.test.ts`.
7. Run `./gates/run.sh 1b`. Fix the first failing test, run again. Then `./gates/run.sh 1a`, `./gates/run.sh 0`, `npm test`, `./scripts/privacy-check.sh`.

## Do not
- Do not use floating point for money.
- Do not add a database package, an ORM or a web framework.
- Do not edit `gates/`.
- Do not change the demo files (`mock-backend/`, `app/`).

Write the report in the format from the README.
