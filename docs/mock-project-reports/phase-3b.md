# PHASE 3B REPORT

Built:
  integrations/shipping/server.ts - (Task 1) the shipping carrier in the other services' style: /health (also in
                                     outage), idempotent POST /shipments (TRK-<boot hex>-<n>, one per order),
                                     GET /shipments/:code with events, POST /admin/advance (the ONLY thing that
                                     moves a package), /admin/state|mode|reset; seven modes: none,
                                     delayed-scans (advance -> 0), lost-package (in_transit -> lost, final),
                                     tracking-regression (in_transit -> back to created, event appended),
                                     address-rejected (422), create-timeout (hold then 504), outage (business
                                     endpoints 503, admin plane + health still answer); 60 s keep-alive
  integrations/shipping/test/shipping.test.ts - 6 tests: idempotence + TRK pattern, hand-driven scans + final
                                     delivered, delayed-scans freeze/thaw, lost + regression rules, 422 +
                                     hold-then-504, outage recoverability
  be/db.ts                          - the shipments table (orderId PRIMARY KEY, trackingCode, status, error) -
                                     no columns added to existing tables
  be/checkout.ts                    - (Task 2) createShipment after a paid order (fixed fake address, client
                                     timeout; 200 -> created, 422 -> address_rejected, timeout ->
                                     shipping_timeout, anything else -> shipping_unavailable); the order JSON
                                     gains shipment { trackingCode, status } | null and shipmentError;
                                     getOrder now follows the carrier with the forward-only rule (created <
                                     in_transit < delivered, lost from created/in_transit, lower/equal
                                     ignored, finals kept, carrier unreachable -> stored status) with the
                                     BE-tracking-accepts-regression bug branch marked SEEDED BUG
  be/server.ts                      - SHIPPING_URL + shippingClientTimeoutMs config (+ /admin/config keys),
                                     GET /orders/:id awaits getOrder with cfg
  bugs/registry.yaml                - BE-tracking-accepts-regression (kind bug, surface be, class app,
                                     severity medium) -> registry OK: 19 entries
  be/test/shipping.test.ts          - 6 tests against real shipping + payment + backend: tracking follows the
                                     carrier, lost, regression ignored/accepted via the flag, four carrier
                                     failures never fail the order, unpaid never calls the carrier, checkout
                                     works with no shipping service at all
  control/scenario.ts               - (Task 3) integrations.shipping.mode validated with the seven modes
  control/stack.ts                  - starts the shipping service (SHIPPING_PORT default 4023, shipping.log),
                                     backend gets SHIPPING_URL, status/stop cover it, its scenario mode is
                                     applied with the other modes before the catalog sync
  runner/src/webrun.ts              - passes SHIPPING_URL to Playwright
  control/test (2 + 2)              - shipping-mode validation + the three integrations together; stack tests:
                                     shipping listed/stopped, scenario mode applied before the sync
  web/src/api.ts, web/src/screens/Order.tsx - (Task 4) the Order type and order-tracking-text:
                                     "Tracking: <code> (<status>)" with the status in words (in transit), or
                                     "Tracking: not available"
  e2e/web/support.ts, checkout-004-tracking.spec.ts - (Task 4) SHIPPING_URL + advanceShipments(); the spec
                                     (case checkout-004, TM-108, regression): pay -> "(created)", advance +
                                     reload -> "(in transit)"
  mock-tools/docs/prd.md, api-spec.md, design-notes.md - (Task 5) prd §7.3-§7.4, api-spec §8.1-§8.4 (forward
                                     only, finals, unpaid, carrier error never fails checkout), design-notes
                                     §5.2
  bugs/README.md, docs/mock-project-decisions.md, be/openapi.yaml - (Task 5) the tracking bug, the shipping
                                     modes block, the Phase 3B decisions (incl. no shipping fee), the Order
                                     schema's new keys

Commands run (results):
  Task 1 hand check (every endpoint + mode)  -> idempotent create (same order -> same TRK code), other order ->
                                               different code, events ["created"], unknown code 404, nothing
                                               moves in 400 ms, scans created -> in_transit -> delivered ->
                                               final, delayed-scans {advanced:0}, lost-package final lost,
                                               regression back to created, 422, 504 after 801 ms, outage
                                               blocks /shipments but health 200. THE HAND CHECK CAUGHT A REAL
                                               BUG: my first version 503'd /admin/mode and /admin/reset in
                                               outage, making the mode unrecoverable - fixed so the admin plane
                                               answers during outage (the gate requires 400 + a working reset)
  node --test shipping (integration)         -> 6/6
  registry validate                           -> "registry OK: 19 entries"
  node --test be/test/shipping + checkout     -> first run: my own test bugs (unwrapping a non-existent
                                               .order wrapper; a 60 ms hold answering 504 before the 500 ms
                                               client timeout, so the case classified as shipping_unavailable
                                               instead of shipping_timeout) - fixed the unwrap and aligned the
                                               timing with the gate (hold 800 > client 500) -> 21/21
  ./gates/run.sh 1c and 3a (Task 2 check)    -> both GATE PASSED (they run with no shipping service: checkout
                                               records shipping_unavailable and stays paid)
  node --test control + stack                -> first run caught two edit-clobbered test headers of mine
                                               (repaired) and one outdated 3A assertion (shipping is now
                                               validated; the "unvalidated other integration" example switched
                                               to a fake giftwrap integration) -> 22/22
  Task 4: typecheck + build + lint            -> clean; "lint: 13 specs, 80 web test ids checked, 0 errors"
  stack + checkout-004 by hand               -> PASS ("Tracking: TRK-... (created)" then "(in transit)");
                                               whole suite -> 13/13; ./gates/run.sh 2c -> GATE PASSED
  Task 6: npm test                           -> 121/121
  ./gates/run.sh 3b                          -> GATE PASSED: phase 3b (16/16, first run)

Gate:
  ./gates/run.sh 3b -> GATE PASSED: phase 3b
  (16/16: idempotent create + read back; scans by hand only; every failure mode; paid order follows the
   carrier; lost; backwards ignored with the bug flag letting it through; four carrier failures never fail
   the order; unpaid never calls the carrier; checkout with no shipping service at all; the bug is a flag in
   the registry; shipping-mode validation; the stack starting shipping + applying the scenario's mode; the
   tracking line, spec and docs; the whole web suite passing in a browser (13 records incl. checkout-004);
   older surfaces; gates intact)

Earlier gates:
  ./gates/run.sh 3a -> GATE PASSED | 2c -> GATE PASSED | 2b -> GATE PASSED | 2a -> GATE PASSED |
  1c -> GATE PASSED | 1b -> GATE PASSED | 1a -> GATE PASSED | 0 -> GATE PASSED
  ./scripts/privacy-check.sh -> OK (295 files scanned)
  npm test -> 121/121

Behaviours seen in a real browser (honest split):
  - Executed in a real browser via Playwright (assertions read, not pixels watched): checkout-004 - a paid
    order showing "Tracking: TRK-... (created)" right after Pay, then, after advanceShipments() and a reload,
    the same line ending "(in transit)" - plus the whole 13-spec suite on a clean stack, twice (hand run and
    gate), with every earlier behaviour unchanged.
  - Checked by hand over HTTP against the real running services (no browser): the carrier's whole surface -
    idempotent creation, the TRK code pattern, scan-by-scan progression with delivered final, the four
    broken-mode rules, 422/504 timing, the outage split - and the backend trio: shipment following the
    carrier, lost, regression ignored then accepted under the flag, and all four carrier failures leaving the
    order paid.
  - Not seen visually in the in-app browser this phase: I did not open it; every UI claim comes from the
    Playwright assertions above.

Not verified:
  nothing - every task check, all nine gates, npm test and the privacy check were run.

Questions:
  none

Decisions:
  docs/mock-project-decisions.md "Phase 3B": no shipping fee by design (every earlier total and its ground
  truth depend on the exact numbers); the outage's recoverable admin plane (learned from the hand check);
  nothing moves by the clock; the forward-only rule with the regression bug as a registry flag; shipments in
  their own table so old database files keep working - verified by the 1c/3a gates running with no shipping
  service at all.
