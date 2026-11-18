# Phase 2C: seeded web bugs behind flags, caught by browser specs

**Goal:** seven deliberate bugs in the web app, each behind a flag that the **backend serves**, so the same build can be correct or broken without a rebuild. Five new browser specs plus the existing ones must catch them. The baseline (no flag on) must be **fully correct**: every spec passes.
**Read first:** README rules, brief sections 5.3, 5.5. Phases 0 to 2B must be done.
**Done when:** `./gates/run.sh 2c` prints `GATE PASSED: phase 2c`, and gates 2b, 2a, 1c, 1b, 1a, 0 still pass.
No new dependencies in this phase.

## How a web bug works (read this twice)
- The web app already loads the flags once at start (`main.tsx` -> `loadFlags`) and passes them down as `flags`. A bug is a **small branch** next to the correct code:
```tsx
// correct: the badge follows the cart
setCart(newCart);
// SEEDED BUG WEB-cart-badge-stale: when ON the badge is not refreshed after a removal
if (isFlagOn(flags, 'WEB-cart-badge-stale')) { /* keep the old cart for the badge */ }
```
- The comment must be exactly `// SEEDED BUG <id>: <what is wrong>` and the guard must be `isFlagOn(flags, '<id>')` with the id as a string literal (the gate searches for both).
- **Never delete the correct code.** With the flag off, behaviour is exactly the correct one.
- The flag value comes from `GET /flags` on the backend; the backend gets it from the active scenario or from `POST /admin/flags`.

## Task 0: make the baseline correct (some of this is wrong today)
Check each item in the running app first, then fix what is wrong. Texts are exact.
1. **Filters survive navigation.** Today `Home.tsx` keeps search, category, in-stock, price range and page in local state, so opening a product and pressing "Back to products" **resets** them. Fix it: keep the filter state in `App.tsx` (or a small module) so it survives navigation inside the session. After `back-to-list-link` the Home screen shows the same category, search text and page as before.
2. **Empty result text.** When a search or filter matches nothing, show `list-empty-text` ("No products found"). It is a `<p>` (not interactive).
3. **Quantity validation on the product page.** If the quantity is empty, below 1 or not a whole number: do **not** call the API, show `add-to-cart-error-text` with "Quantity must be at least 1", stay on the page.
4. **Campaign error is cleared on a new attempt.** In the cart, every time `apply-campaign-button` is clicked, clear `campaign-error-text` first; it only shows again if the new attempt fails.
5. **The pay button is guarded.** On the checkout screen `pay-button` is disabled while a payment request is running, and a second click while one is running is ignored.
6. Re-run `./gates/run.sh 2b` (the six old specs must still pass) and `./gates/run.sh 2a`.

## Task 1: backend flags for web bugs
Today the backend knows a fixed list of flag ids. Change it so the list of flag ids is **every id in the bug registry** (`bugs/registry.yaml`, read with the functions in `control/registry.ts`), whatever its surface. `GET /flags` lists all of them (default `false`); `POST /admin/flags` accepts any of them (unknown ids still give 400). At start-up, besides `backend.modes` and `backend.bugs`, also switch on the ids in `surfaces.web.bugs` and `surfaces.mobile.bugs` of the active scenario. Nothing else changes in the backend. Own tests: at least **3** in `be/test/` (web flag listed, toggled, scenario boot).
Check: `./gates/run.sh 1b` and `1c` still pass.

## Task 2: the registry
Extend `control/registry.ts` validation: an entry with `surface: web` (or `ios`, `android`, `mobile`) **must** have a non-empty `caught_by_cases`; an optional field `classifier_guess`, if present, must be one of `app`, `selector`, `env`, `test`, `driver`. Errors name the id and the bad value (for example `WEB-bad-guess: classifier_guess "banana" is not a failure class`). Own tests: at least **2** in `control/test/`.

Add these 7 entries to `bugs/registry.yaml` (all `kind: bug`, `surface: web`, `expected_failure_class: app`, write a good one-sentence `summary` each):

| id | caught_by_cases | severity | extra |
|---|---|---|---|
| `WEB-cart-badge-stale` | `[cart-001]` | medium | |
| `WEB-filter-resets-on-back` | `[catalog-002]` | low | |
| `WEB-search-ignores-category` | `[catalog-003]` | medium | |
| `WEB-quantity-zero-swallowed` | `[cart-003]` | low | |
| `WEB-campaign-error-sticky` | `[cart-004]` | low | |
| `WEB-pay-double-submit` | `[checkout-003]` | high | |
| `WEB-pay-button-hidden` | `[checkout-001]` | high | `classifier_guess: selector` |

`WEB-pay-button-hidden` is the interesting one: the real cause is an app bug, but the failure looks like a missing element, so the automatic classifier will say `selector`. The registry records both: the truth (`expected_failure_class: app`) and the guess (`classifier_guess: selector`).

## Task 3: the seven bugs (each one small, each one behind its flag)
| Flag | When ON, the web app does this wrong |
|---|---|
| `WEB-cart-badge-stale` | after **removing** a cart line the header badge keeps the old number (it is refreshed after adding, not after removing). |
| `WEB-filter-resets-on-back` | `back-to-list-link` resets the filters (category, search, page) instead of keeping them. |
| `WEB-search-ignores-category` | when a search text is set, the category is **left out** of the request, so a search runs over all categories. |
| `WEB-quantity-zero-swallowed` | the quantity validation of Task 0 item 3 is skipped: the request is sent, the backend answers 400, and the error is swallowed (no text shown, no navigation). |
| `WEB-campaign-error-sticky` | the campaign error is **not** cleared on a new attempt, so after a failed code and then a valid code the old error text stays visible. |
| `WEB-pay-double-submit` | the pay button is not disabled and a second click is not ignored, so a double click sends **two** checkout requests (two orders, stock goes down twice). |
| `WEB-pay-button-hidden` | `pay-button` is **not rendered** until the user has changed `payment-method-select` at least once (a real user who just clicks pay never sees it). |

## Task 4: five new specs (same rules as phase 2B: header, only `regression` tag, `getByTestId`, no sleeps, no retries, never `/admin/reset`)
| Case | What the spec does |
|---|---|
| `catalog-002-filter-survives-back` | open `/`, choose `outdoor` in `category-select`, click `product-card-p-1001`, click `back-to-list-link`: `category-select` has value `outdoor` and `product-card-p-1003` is not visible. |
| `catalog-003-search-with-category` | choose `outdoor` in `category-select`, type `lamp` in `search-input`: `list-empty-text` shows "No products found" and `product-card-p-1003` is not visible. |
| `cart-003-quantity-validation` | sign in, open `#/product/p-1003`, fill `quantity-input` with `0`, click `add-to-cart-button`: `add-to-cart-error-text` shows "Quantity must be at least 1", the URL still ends with `#/product/p-1003`, and `cart-badge` shows `0`. |
| `cart-004-campaign-error-clears` | sign in, add one Desk Lamp, apply `OLD20`: "This campaign has expired" is shown. Apply `SAVE10`: `campaign-error-text` is **not visible** and `cart-discount-text` shows "Discount USD 1.00". |
| `checkout-003-no-double-charge` | sign in, add one Desk Lamp, go to checkout. Read the stock of `p-1003` through the API (`GET ${API_URL}/products/p-1003`, field `stock`) as `before`. Hold every checkout request for a moment so a double click always sends two (see the code below). Double-click `pay-button`. Wait for the URL to contain `#/order/`. Then `await expect.poll(...)` that the stock read again from the API equals `before - 1`. |

For `checkout-003` use this network shaping (a delay inside a route handler is allowed; `waitForTimeout` in the test body is still forbidden):
```ts
await page.route('**/checkout', async (route) => {
  await new Promise((r) => setTimeout(r, 300));   // network shaping, not a test wait
  await route.continue();
});
await page.getByTestId('pay-button').dblclick();
```
Check each new spec with the flag **off** (it must pass) and **on** (it must fail), by hand:
```bash
node control/cli.ts stack start
# switch a flag on a running stack with a one-line Node script:
node -e "fetch('http://127.0.0.1:4010/admin/flags',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({on:['WEB-cart-badge-stale']})}).then(r=>r.json()).then(console.log)"
node runner/src/cli.ts run --surface web --mode live --flow cart-001 --env local
node control/cli.ts stack stop
```
The web app reads the flags when the page loads, so each spec run sees the current value. Use `"off"` instead of `"on"` to switch the flag off again.

## Task 5: scenarios and docs
- `scenarios/web-clean/scenario.yaml`: no bug on (`surfaces.web.bugs: []`), `clock` any valid date.
- `scenarios/web-bugs-all/scenario.yaml`: all seven web bugs on under `surfaces.web.bugs`.
- Both must pass `node control/cli.ts scenario apply <name>` (use `MOCK_STATE_DIR=/tmp/x`).
- `bugs/README.md`: a table of the seven web bugs (id, what is wrong, which spec catches it, the real class and the classifier guess), and a section "How to switch a bug": (1) in a scenario under `surfaces.web.bugs`, (2) at runtime with `POST /admin/flags` (`{"on":[...],"off":[...]}`), (3) the web app reads flags when the page loads.
- Add an entry `Phase 2C` to `docs/mock-project-decisions.md`: the five baseline fixes of Task 0 (and that the filters bug was a real baseline bug), the flag design, the `classifier_guess` field and why it exists.

## Task 6: run everything
```bash
./gates/run.sh 2c        # several minutes: it runs every spec on a clean stack and then each bug on and off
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
- Do not make a bug **always** on or leave a flag set in a file: the default of every flag is off.
- Do not let one bug break a spec it is not meant to break (the gate checks one example).
- Do not delete the correct code under a bug.
- Do not add retries, sleeps or `waitForTimeout` to make a spec pass. If a spec is flaky, find out why.
- Do not tag specs `smoke` or `critical`.
- Do not edit `gates/` or `.claude/`.

Write the report in the format from the README. Say which behaviours you saw in a real browser.
