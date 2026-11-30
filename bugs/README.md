# bugs/

The registry of every seeded bug and failure mode: `registry.yaml` lists each id,
kind (bug or mode), surface, summary, the cases that should catch it, the true
failure class, an optional `classifier_guess`, and the severity. The registry is
also the backend's list of flag ids: every id here is served by `GET /flags` and
switchable at runtime.

## The seven seeded web bugs

| id | What is wrong | Caught by | True class | Classifier guess |
|---|---|---|---|---|
| `WEB-cart-badge-stale` | After removing a cart line the header badge keeps the old number. | `cart-001` | app | app |
| `WEB-filter-resets-on-back` | Going back to the product list resets the category, search and page. | `catalog-002` | app | app |
| `WEB-search-ignores-category` | With a search text set, the category is left out of the request. | `catalog-003` | app | app |
| `WEB-quantity-zero-swallowed` | An invalid quantity is sent to the backend and the 400 is swallowed. | `cart-003` | app | app |
| `WEB-campaign-error-sticky` | The campaign error is not cleared on a new attempt. | `cart-004` | app | app |
| `WEB-pay-double-submit` | A double click on Pay sends two checkout requests. | `checkout-003` | app | app |
| `WEB-pay-button-hidden` | The pay button is not rendered until the payment method was changed once. | `checkout-001` | **app** | **selector** |

`WEB-pay-button-hidden` is the interesting one: the real cause is an app bug,
but the failure looks like a missing element, so the automatic classifier will
say `selector`. The registry records both: the truth (`expected_failure_class:
app`) and the guess (`classifier_guess: selector`).

## The seeded catalog-sync bugs (backend)

| id | What is wrong | True class |
|---|---|---|
| `BE-sync-accepts-stale-feed` | The catalog sync accepts a sellers feed older than 24 hours instead of refusing it with 409 `feed_stale`. | app |
| `BE-sync-accepts-wrong-currency` | The catalog sync imports a seller record whose currency is not USD instead of skipping it. | app |

They are ordinary backend flags: switch them in a scenario under `backend.bugs`
or at runtime with `POST /admin/flags` (`{"on":["BE-sync-accepts-stale-feed"]}`).

## The seeded tracking bug (backend)

| id | What is wrong | True class |
|---|---|---|
| `BE-tracking-accepts-regression` | The order's tracking status accepts a backwards report from the carrier (e.g. back to "created") instead of ignoring it. | app |

An ordinary backend flag too: `backend.bugs` in a scenario, or `POST /admin/flags`.

## The seeded security bug (backend)

| id | What is wrong | True class |
|---|---|---|
| `BE-order-visible-to-others` | `GET /orders/<id>` skips the owner check, so a signed-in customer can read another customer's order instead of getting the 404 of API §6.1. | app |

An ordinary backend flag too: `backend.bugs` in a scenario, or `POST /admin/flags`.

**Mobile bugs come in phase 3D.** The mobile app (`mobile/`) is the clean
baseline in phase 3C; its seeded bugs (iOS-only, Android-only and shared) will
be added behind flags in the registry, like the web ones.

## The eight seeded mobile bugs

Four appear on **both** platforms (`surface: mobile`), two on **iOS only**
(`surface: ios`), two on **Android only** (`surface: android`). The
platform-only ones carry a second guard `Platform.OS === 'ios'|'android'` next
to their flag check, so the flag can be on everywhere while only the named
platform shows the bug.

| id | What is wrong | Platform | Caught by | True class | Classifier guess |
|---|---|---|---|---|---|
| `MOB-cart-badge-stale` | After removing a line the header badge keeps the old number. | both | `cart-001` | app | app |
| `MOB-campaign-error-sticky` | The campaign error is not cleared on a new attempt. | both | `cart-004` | app | app |
| `MOB-quantity-zero-swallowed` | An invalid quantity is sent and the 400 is swallowed. | both | `cart-003` | app | app |
| `MOB-search-ignores-category` | With a search set, the category is left out of the request. | both | `catalog-003` | app | app |
| `MOB-ios-back-resets-filters` | Back-to-products resets the filters instead of keeping them. | iOS | `catalog-002` | app | app |
| `MOB-ios-email-shown-uppercase` | The signed-in e-mail is shown in upper case. | iOS | `signin-001` | app | app |
| `MOB-android-badge-hidden-when-zero` | The cart badge is not rendered when the count is 0. | Android | `cart-001` | **app** | **selector** |
| `MOB-android-hardware-back-exits-checkout` | Hardware back on the checkout leaves the app instead of going to the cart. | Android | `checkout-003` | app | app |

`MOB-android-badge-hidden-when-zero` is the mobile twin of
`WEB-pay-button-hidden`: the badge element disappears, so Maestro reports
"element not found" and the classifier will say `selector`; the registry
records both the truth and the guess.

### How to switch a mobile bug

1. **In a scenario**, under the surface keys (shared bugs under
   `surfaces.mobile.bugs`, iOS-only under `surfaces.ios.bugs`, Android-only
   under `surfaces.android.bugs`) - see `scenarios/mobile-bugs-all` for all
   eight at once.
2. **At runtime** on a running backend: `POST /admin/flags` with
   `{"on":["MOB-cart-badge-stale"]}` (the flag list comes from the registry,
   so all eight are served by `GET /flags`).
3. The app reads the flags once at start, so apply the scenario before
   launching the app (the `stack` and the backend pick the scenario up at
   boot).

## Integration modes in scenarios

A scenario can set the failure mode of each integration service; the stack
applies them (and then runs the catalog sync) when it starts:

```yaml
integrations:
  payment: { mode: none }        # none, decline, timeout, duplicate-webhook,
                                 # delayed-webhook, three-ds-required, refund-fails,
                                 # injected-memo, late-approval
  sellers:  { mode: none }       # none, stale-feed, malformed-record, wrong-currency,
                                 # duplicate-sku, injected-description, outage
  shipping: { mode: none }       # none, delayed-scans, lost-package, tracking-regression,
                                 # address-rejected, create-timeout, outage
```

A bad mode is refused by `control scenario apply` with the integration and the
value named. `stack start` prints one line `catalog sync: <error code>` when the
sync is refused (a stale feed, an outage) and continues; a clean stack imports
the seller products before it reports `stack up`.

## How to switch a bug

1. **In a scenario** (`scenarios/<name>/scenario.yaml`), list the ids under
   `surfaces.web.bugs` (or `backend.bugs` for backend ids) and apply it before
   the services start:
   ```bash
   MOCK_STATE_DIR=/tmp/bench node control/cli.ts scenario apply web-bugs-all
   node control/cli.ts stack start
   ```
2. **At runtime** on a running backend:
   ```bash
   node -e "fetch('http://127.0.0.1:4010/admin/flags',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({on:['WEB-cart-badge-stale']})}).then(r=>r.json()).then(console.log)"
   ```
   with `{"off":[...]}` to switch it off again. Unknown ids give 400.
3. The web app reads the flags once **when the page loads** (`GET /flags` in
   `main.tsx`), so a spec run sees the current value on every fresh page.

## Changes (`kind: change`)

A change is not a defect: it is a legitimate change to the product that the team
must notice and keep its automation in step with. A change is a registry entry of
kind `change` (so it is a backend flag too), and a scenario switches it on with
`surfaces.<surface>.changes`:

```yaml
surfaces:
  web:
    changes: [CHG-add-to-basket]
```

| id | What changed | Breaks | Class to expect |
|---|---|---|---|
| `CHG-add-to-basket` | The Add to cart button on the product page is renamed **Add to basket** and its test id becomes `add-to-basket-button`. | `cart-001` .. `cart-004`, `checkout-001` .. `checkout-004` | selector |

The change arrives by itself: with the flag on, the button and its test id really
change in the app. The team is not told what to do about it; in the
`change-rename-chat` scenario one chat message announces it among normal chatter.
