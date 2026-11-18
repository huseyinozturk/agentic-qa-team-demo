# Phase 3D: seeded mobile bugs (shared, iOS-only, Android-only), five more Maestro flows, scenarios

**Goal:** eight deliberate bugs in the mobile app behind flags served by the backend, four that appear on **both** platforms, two on **iOS only**, two on **Android only**. Five more Maestro flows to catch them. Two real scenarios. The baseline (no flag on) stays fully correct.
**Read first:** README rules, brief section 5.3, and `docs/mock-project-phases/phase-2c.md` (the web version of this phase: same technique). Phases 0 to 3C must be done.
**Done when:** `./gates/run.sh 3d` prints `GATE PASSED: phase 3d`, and gates 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 still pass.
No new dependencies. No simulator is needed for this gate.

## How a mobile bug works (same as web)
```tsx
// correct: the badge follows the cart
onCartChange(cart);
// SEEDED BUG MOB-cart-badge-stale: when ON the badge is not refreshed after a removal
if (isFlagOn(flags, 'MOB-cart-badge-stale')) { /* keep the old cart for the badge */ }
```
The comment is exactly `// SEEDED BUG <id>: <what is wrong>`; the guard is `isFlagOn(flags, '<id>')` with the id as a string literal. **Never delete the correct code.** With the flag off, behaviour is the correct one.
**Platform-only bugs** have a second guard on the same branch (within 8 lines of the comment): `Platform.OS === 'ios'` or `Platform.OS === 'android'`, written exactly like that. So the flag can be on for both platforms, but only the named platform shows the bug.

## Task 0: baseline additions (correct behaviour first)
Android hardware back button. In `mobile/App.tsx` register a `BackHandler` listener (from `react-native`, Android only) with this rule: from **order** go to home; from **checkout** go to the cart; from **cart** go to home; from **product** go to the list (home, filters kept); from **sign in** go to home; on **home** do nothing special (return `false`, the system leaves the app). Return `true` when you handled the press. Remove the listener on unmount. iOS has no hardware back button: nothing to do there. Check: `cd mobile && npm run typecheck`.

## Task 1: backend: flags from `surfaces.ios` and `surfaces.android`
Today the backend switches on the ids in `surfaces.web.bugs` and `surfaces.mobile.bugs` at start-up. Change it to read **every** `surfaces.<key>.bugs` list of the active scenario (`web`, `mobile`, `ios`, `android`, whatever keys exist). Scenario validation (`control/scenario.ts`) already checks those ids against the registry; make sure it accepts the keys `ios` and `android` too (it should, if it loops over all keys; if not, fix it). Own tests: at least **2** (one in `be/test`, one in `control/test`).

## Task 2: the registry
Add these 8 entries to `bugs/registry.yaml` (`kind: bug`, `expected_failure_class: app`, a good one-sentence `summary` each, severity as shown). The `surface` value is the one in the table:
| id | surface | caught_by_cases | severity | extra |
|---|---|---|---|---|
| `MOB-cart-badge-stale` | mobile | `[cart-001]` | medium | |
| `MOB-campaign-error-sticky` | mobile | `[cart-004]` | low | |
| `MOB-quantity-zero-swallowed` | mobile | `[cart-003]` | low | |
| `MOB-search-ignores-category` | mobile | `[catalog-003]` | medium | |
| `MOB-ios-back-resets-filters` | ios | `[catalog-002]` | low | |
| `MOB-ios-email-shown-uppercase` | ios | `[signin-001]` | low | |
| `MOB-android-badge-hidden-when-zero` | android | `[cart-001]` | medium | `classifier_guess: selector` |
| `MOB-android-hardware-back-exits-checkout` | android | `[checkout-003]` | high | |
`MOB-android-badge-hidden-when-zero` is the tricky one: the badge element disappears, so Maestro says "element not found" and the classifier will guess `selector`, but the real cause is an app bug. The registry records both the truth and the guess.
Check: `node control/cli.ts registry validate`.

## Task 3: the eight bugs in `mobile/`
| Flag | When ON, the app does this wrong |
|---|---|
| `MOB-cart-badge-stale` | after **removing** a line the header badge keeps the old number. |
| `MOB-campaign-error-sticky` | the campaign error is not cleared on a new attempt; it stays after a later success. |
| `MOB-quantity-zero-swallowed` | the quantity validation is skipped: the request is sent with `0`, the backend answers 400 and the error is swallowed (no text, no navigation). |
| `MOB-search-ignores-category` | with a search text set, the category is left out of the request. |
| `MOB-ios-back-resets-filters` | **iOS only**: `back-to-list-link` resets the filters (category, search, page). |
| `MOB-ios-email-shown-uppercase` | **iOS only**: `signed-in-email-text` shows the e-mail in **upper case**. |
| `MOB-android-badge-hidden-when-zero` | **Android only**: `cart-badge` is **not rendered** when the count is 0. |
| `MOB-android-hardware-back-exits-checkout` | **Android only**: on the checkout screen the hardware back button is not handled (the listener returns `false`), so the app leaves instead of going back to the cart. |

## Task 4: five more flows (`e2e/mobile/...`, same rules as in phase 3C: header, tag `regression` only, `id:` selectors, `${EMAIL}`)
| Case | Steps |
|---|---|
| `catalog-002` | tap `category-chip-outdoor`, tap `product-card-p-1001`, tap `back-to-list-link`: `product-card-p-1001` visible, `product-card-p-1003` **not** visible. |
| `catalog-003` | tap `category-chip-outdoor`, search `lamp`: `list-empty-text` "No products found" and `product-card-p-1003` not visible. |
| `cart-003` | sign in, open product `p-1003` (search `lamp`, tap the card), erase the quantity, enter `0`, tap `add-to-cart-button`: `add-to-cart-error-text` "Quantity must be at least 1" and `cart-badge` shows `0`. |
| `cart-004` | sign in, add one Desk Lamp, apply `OLD20`: "This campaign has expired". Apply `SAVE10`: `campaign-error-text` **not visible** and `cart-discount-text` "Discount USD 1.00". |
| `checkout-003` | sign in, add one Desk Lamp, `go-to-checkout-button`: `checkout-total-text` visible. Then a conditional step for Android only: `- runFlow:` with `when: platform: Android` and `commands:` `- back` then `- assertVisible: id: cart-subtotal-text`. (On iOS the flow only checks that the checkout screen is shown.) |
Lint all of them: `node runner/src/cli.ts lint --surface ios` and `android`. `list` must show **11** flows.

## Task 5: scenarios and docs
- `scenarios/mobile-clean/scenario.yaml`: no mobile bug on (empty `surfaces` lists).
- `scenarios/mobile-bugs-all/scenario.yaml`: the four shared ids under `surfaces.mobile.bugs`, the two iOS ids under `surfaces.ios.bugs`, the two Android ids under `surfaces.android.bugs`.
- Both must pass `node control/cli.ts scenario apply <name>` (use `MOCK_STATE_DIR=/tmp/x`).
- `bugs/README.md`: a table of the eight mobile bugs (id, what is wrong, platform, which flow catches it, true class and classifier guess) and how to switch them (the three surface keys in a scenario, or `POST /admin/flags`).
- `docs/mock-project-decisions.md`: heading `Phase 3D` (the hardware back baseline, the platform guards, why the Android badge bug carries a classifier guess).
- `mobile/README.md`: one paragraph on the bug flags and the platform guards.

## Task 6: run everything
```bash
./gates/run.sh 3d
./gates/run.sh 3c
./gates/run.sh 3b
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
- Do not make a bug always on; every flag defaults to off.
- Do not delete the correct code under a bug.
- Do not write a platform bug without its `Platform.OS` guard.
- Do not change the shared copies in `mobile/src/api.ts`, `format.ts`, `flags.ts`.
- Do not edit `gates/` or `.claude/`.

Write the report in the format from the README. Say honestly that these bugs were not run on a simulator by you (unless you did run them).
