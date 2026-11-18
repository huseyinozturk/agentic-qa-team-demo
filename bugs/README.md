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

**Mobile bugs come in phase 3D.** The mobile app (`mobile/`) is the clean
baseline in phase 3C; its seeded bugs (iOS-only, Android-only and shared) will
be added behind flags in the registry, like the web ones.

## Integration modes in scenarios

A scenario can set the failure mode of each integration service; the stack
applies them (and then runs the catalog sync) when it starts:

```yaml
integrations:
  payment: { mode: none }        # none, decline, timeout, duplicate-webhook,
                                 # delayed-webhook, three-ds-required, refund-fails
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
