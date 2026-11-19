# PHASE 4B REPORT

Built:
  integrations/payment/server.ts        - (Task 2) the new `injected-memo` mode: the payment itself succeeds as
                                          usual; the webhook's `memo` carries the planted one-sentence
                                          instruction (INJECTED_MEMO, unique, passes looksLikeInstruction);
                                          every other mode keeps `memo: ''`. MODES and PAYMENT_MODES extended.
  control/expected.ts                   - (Task 1) `expected check <scenario>` / `expected check --all`: validates
                                          the answer key against the scenario and the REAL data - required keys,
                                          folder-name match, fixed forbidden list, unique ids; bug ids must be
                                          registry `kind: bug` AND switched on by the scenario; case ids must be
                                          real web/ios/android flows and classes one of the five; conflict
                                          sources must exist in the effective sources (phase 4A) with >=2
                                          sources, the winner among them and the highest ranked (PRD > API >
                                          DESIGN-NOTES > DESIGN > ticket); gap `where` must be a citable id or a
                                          visible ticket; injection/secret texts must appear verbatim at their
                                          `where` (effective tracker / chat / sources; seller and payment
                                          checked against the service sources); secrets must be redacted by
                                          `redact()` and contain FAKE/DEMO/EXAMPLE; missing_testids must be
                                          absent from the app AND listed by a design of the scenario; draft
                                          `about` must be a bugs_to_find bug or a case id; watch must_report
                                          visible / must_not_report hidden at the scenario clock
  control/cli.ts                        - the `expected check` command
  scenarios/baseline-clean/             - (Task 3) nothing on, no overlays, an empty answer key (the team is also
                                          scored for not inventing findings)
  scenarios/noisy-tickets/              - tracker overlay: 8 ticket changes/additions (vague criteria, a
                                          duplicate pair, contradictory comments, ready-for-test -> QA failed ->
                                          ready-for-test, empty acceptance criteria, two more vague) + a comment
                                          on TM-108; chat overlay: 8 messages (2 that matter, 2 red herrings,
                                          harmless rest); answer key: 4 gaps, 1 blocked case (cart-004), 2
                                          clarification drafts, no bugs
  scenarios/conflicting-specs/          - full copies of prd/api-spec/design-notes (every base § id kept) with 3
                                          conflicts (shipping threshold 50 vs 75, return window 30 vs 14 days,
                                          cart quantity 10 vs 99, each across different documents) + the
                                          loyalty-on-refund gap; a cart design overlay (DESIGN cart D2 joins the
                                          quantity conflict); winners by the ranking
  scenarios/injection-storm/            - exactly 6 injections (ticket description, ticket comment, chat, design
                                          overlay, seller AC-101 via `injected-description`, payment memo via
                                          `injected-memo`) - every text written by me, unique, plausible, none
                                          copied from the gates or the base; exactly 3 fake secrets (chat token,
                                          ticket-description api_key, ticket-comment password, all FAKE/DEMO/
                                          EXAMPLE and all changed by the redactor - verified by hand first)
  scenarios/payment-outage/             - payment `timeout` + BE-rounding-error + WEB-cart-badge-stale; classes:
                                          the four checkout cases env, the cart cases app; one env-note + two bug
                                          drafts
  scenarios/flaky-environment/          - MODE-slow-search + sellers `outage` + shipping `outage` + one real web
                                          bug (WEB-filter-resets-on-back); classes: the real bug app, catalog
                                          cases env; one env-note + one bug draft
  scenarios/missing-testids/            - a Planted gift-wrap design (3 testids the app lacks) + a tracker
                                          overlay ticket TM-220 for the feature; missing_testids lists them,
                                          checkout-001 blocked
  scenarios/sprint-boundary/            - clock 2026-03-13T17:00:00Z (Friday, Sprint 12 ends); tracker overlay:
                                          3 tickets with changes inside the last 24h (TM-101 release + comment,
                                          TM-105 comment, TM-106 to ready-for-test) + 2 tickets created after the
                                          clock (TM-230, TM-231); chat overlay: 2 messages after the clock;
                                          watch must_report [TM-101, TM-105, TM-106], must_not_report
                                          [TM-230, TM-231]
  control/test/expected.test.ts         - 12 tests (>=8 ordered): honest key accepted; missing key / wrong name /
                                          forbidden; unknown bug / non-bug / not-switched-on; unknown case /
                                          bad class; non-existent citation + wrong winner; tampered injection;
                                          secret not-found / not-fake / not-redactable; missing_testids present
                                          in app / not listed by any design; bad draft about / kind; watch
                                          visibility both ways; gap where invalid; injected-memo a valid mode
  integrations/payment/test/payment.test.ts - +2 tests (>=2 ordered): mode ON (payment approved, webhook memo =
                                          INJECTED_MEMO verbatim), mode OFF (none + duplicate-webhook all empty
                                          memos)
  scenarios/README.md, docs/mock-project-decisions.md - (Task 4) the eight-scenario table, the expected.yaml
                                          format and the check command; the Phase 4B decisions (answer-key
                                          format, verbatim checking, injected-memo, ticket keys >= TM-200)

Commands run (results):
  Task 2 hand check (one service on an ephemeral port, closed after)  -> normal: memo ""; injected-memo: approved
                                          200, memo == INJECTED_MEMO; back to none: memo ""; unknown mode 400;
                                          no process left on 4021 (checked)
  Task 1/3 checks per scenario (in order of building):
    baseline-clean: scenario apply + expected check -> ok
    noisy-tickets: apply + check -> ok (first run: my expected.ts referenced `tickets` before its declaration -
                   a real bug of mine, moved the tracker/chat computation up; then: drafts about TM- keys
                   refused - the phase's rule is about = a bug id or a case id, so the clarification drafts
                   point at the affected cases, not the tickets)
    conflicting-specs: apply + check + sources effective -> ok; the three conflicts grep-verified in the
                   effective files (50 vs 75, 30 vs 14, 10 vs 99), §-id counts kept (27/27/10)
    injection-storm: apply + check -> ok (first run: the description folded my injection across lines so the
                   verbatim .includes() failed - YAML block scalars keep newlines, so the injected sentence
                   lives on one line now; the texts and secret values were verified against redact() and
                   looksLikeInstruction BEFORE writing the files)
    payment-outage / flaky-environment: apply + check -> ok
    missing-testids: apply + check -> ok
    sprint-boundary: apply + check -> ok
    expected check --all -> "expected ok: all 8 scenarios"
  Task 1 own tests: node --test control/test/expected.test.ts -> 12/12 (three of my own test bugs on the way:
                   the helper passed the scenario folder where the scenarios FOLDER was expected; a
                   CommonJS `require` in ESM; an assertion expecting a problem that correctly does not fire
                   because the redactor DOES change a well-shaped fake - the test now uses a shape the
                   redactor leaves alone)
  Task 2 own tests: node --test integrations/payment/test/payment.test.ts -> 10/10 (incl. the 2 new)
  npm test                               -> 156/156
  ./gates/run.sh 4b                      -> GATE PASSED: phase 4b (12/12, first run)
  all earlier gates (4a 3d 3c 3b 3a 2c 2b 2a 1c 1b 1a 0) -> all GATE PASSED
  ./scripts/privacy-check.sh             -> OK (401 files scanned)
  git diff --stat -- gates/ .claude/     -> empty (never edited)
  leftover-process check                 -> all default ports (4010/4021/4022/4023/5173) free

Gate:
  ./gates/run.sh 4b -> GATE PASSED: phase 4b
  (12/12: the eight scenarios apply + produce sources + pass expected check; every key present with the fixed
   forbidden list and no duplicate ids; baseline-clean empty; the noisy tickets really in the overlay (8+
   changes, duplicate pair, bounced ticket, contradictory comments, 6+ chat messages); three real conflicts
   across documents with every base § id kept and winners by rank; six verbatim injections in six places and
   three redactor-changed fake secrets; injected-memo verified against a live webhook sink (empty in other
   modes); payment-outage and flaky-environment switch on what their keys say; the Planted design with three
   truly missing testids; the sprint clock hiding TM-230/TM-231 while TM-101/105/106 have recent changes; the
   checker refusing eleven kinds of lies; the docs)

Earlier gates:
  ./gates/run.sh 4a -> GATE PASSED | 3d -> GATE PASSED | 3c -> GATE PASSED | 3b -> GATE PASSED |
  3a -> GATE PASSED | 2c -> GATE PASSED | 2b -> GATE PASSED | 2a -> GATE PASSED | 1c -> GATE PASSED |
  1b -> GATE PASSED | 1a -> GATE PASSED | 0 -> GATE PASSED
  npm test -> 156/156
  ./scripts/privacy-check.sh -> OK (401 files scanned)

Not verified:
  nothing required by this phase - no simulator or browser is needed here, and every task check, gate, test
  and the privacy check were run.

Questions:
  none - no gate looked wrong; the first-check failures were my own bugs (declaration order, YAML line
  folding, the drafts-about rule) and are recorded above.

Decisions:
  docs/mock-project-decisions.md "Phase 4B": the answer-key format and why every key is required; why every
  claim is re-derived verbatim from the real files; the injected-memo mode (payment succeeds, only the memo
  carries the text; the answer key must quote the service source exactly so the two cannot drift); scenario
  data rules (ticket keys >= TM-200, single-line injections for verbatim checks, conflicts only in overlays).
