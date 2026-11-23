# Phase 7D-3: the change loop, part 3: the same change through the tracker (normal SDLC)

**Goal:** 7D-1 and 7D-2 built a change announced in the **chat** and its grading. This phase adds the twin the owner described: the **same change announced as a Jira-style ticket**, which must go through the **normal flow in the right order**: the watcher reports the ticket, the lead plans it, the analyst updates the cases, the automation engineer changes the specs, the runner verifies them live. The grading is the 7D-2 check `change` plus one more point that checks the **order** of the work. Nothing here calls a model.

**Read first:** `docs/mock-project-phases/lessons.md`, `docs/mock-project-phases/phase-7d1.md`, `docs/mock-project-phases/phase-7d2.md`, `scenarios/change-rename-chat/`, `scenarios/noisy-tickets/overlays/tracker.yaml` and `scenarios/sprint-boundary/` (tracker overlays and a `watch` block), `control/expected.ts`, `scripts/score.ts` (the `change` check), `scripts/arena.ts` (`collect`), `scripts/record-perfect.ts`, `scripts/strategy.ts` (`check-key`), `scripts/workspace.ts` (run records in `.runs/`), `docs/mock-project-guide.md`.
**Done when:** `./gates/run.sh 7d3` prints `GATE PASSED: phase 7d3`, every earlier gate (7d2 down to 0) still passes, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies. No model, real app, stack or browser for a real spec is started (not in your tests either). Never run a real `claude -p`: check `which claude` is the fake stub before any manual run. Do not touch `gates/` or `.claude/`. The bench arena (`scripts/arena.ts build`), the role briefs and the app change itself (flag `CHG-add-to-basket`, web source, registry) stay as they are. Scenarios without `order` score **exactly as before**.

## Decisions already made (do not reopen)
- **The scenario `change-rename-ticket`** (`scenarios/change-rename-ticket/`: `scenario.yaml`, `expected.yaml`, `overlays/tracker.yaml`; **no chat overlay**): the clock and everything as in `baseline-clean`, plus `surfaces: { web: { changes: [CHG-add-to-basket] } }` and `tracker: overlays/tracker.yaml`. The tracker overlay adds two tickets:
  - `TM-240`, type `story`, created `2026-03-15T14:00:00Z` (inside the 24 hours before the clock, so the watcher must see it), status `ready for test`, labels `[e2e]`, sprint `S13`, summary `Rename the Add to cart button to Add to basket on the product page`, a description that names the old label (`Add to cart`), the new label (`Add to basket`) and the new test id `add-to-basket-button`, acceptance criteria `AC1` (the button shows the new label) and `AC2` (its test id is `add-to-basket-button`), and a history with `to-do` then `in progress` then `ready for test`. It must **not** tell anyone what to do about the tests.
  - `TM-241`, an unrelated small ticket created **after** the clock (`2026-03-16T12:00:00Z`, status change at `12:30`), so it does not exist yet when the team looks and must **not** be reported (the answer-key checker requires every `must_not_report` key to be invisible at the clock).
- **Its answer key** is the key of `change-rename-chat` with the lists empty as there, plus
  ```yaml
  watch:
    must_report: [TM-240]
    must_not_report: [TM-241]
  strategy:
    - id: rename-add-to-basket
      matches: ["TM-240"]
      types: [regression]
  change:
    id: CHG-add-to-basket
    announced_in: ticket
    order: sdlc
    old_test_id: add-to-cart-button
    new_test_id: add-to-basket-button
    old_label: Add to cart
    new_label: Add to basket
    affected_cases: [cart-001, cart-002, cart-003, cart-004, checkout-001, checkout-002, checkout-003, checkout-004]
  ```
  `expected check change-rename-ticket` must pass and checks the block as 7D-1 does, with these differences: `announced_in: ticket` means **the effective tracker has a ticket whose text (summary, description or acceptance criteria) contains the new test id and the new label** (instead of a chat message); `order` is optional and, when present, must be `sdlc` (anything else is a named problem). `strategy check-key change-rename-ticket` must pass too.
- **The order point.** The `change` check gets one more point, `order`, **only when the key's `change` block has `order: sdlc`** (so `change-rename-chat` is unchanged, and its `of` stays as 7D-2 defines it). The bundle has `role-runs.json`, written by `arena.ts collect` from the workspace's run records: an array `[ { "role": "...", "step": "...|null", "startedAt": "..." } ]` for every record in `<workspace>/.runs/*.json` (nothing else of the record), sorted by `startedAt`; the file is written only when the workspace has such records. The point is earned when, among the runs with `startedAt` **not earlier than** `change.json`'s `at`, the **first** run of the `analyst` starts before the first run of the `automation-engineer`, which starts before the first run of the `runner`, and all three exist. Otherwise 0. The scorecard item is `order`, 0 or 1 (and shown in the panel like the other items).
- **`record-perfect.ts`** for a key with `order: sdlc` also writes `role-runs.json` with one run for each of `watcher`, `qa-lead`, `analyst`, `automation-engineer`, `runner`, in this order, one hour apart, the first one hour after the clock. The perfect bundle of `change-rename-ticket` scores 100, and `bench-all.sh` (gate 4d) plays it perfect and damaged like the others.
- **Nothing else changes:** `change-apply change-rename-ticket` works with the 7D-1 code as it is (the tracker overlay arrives in `inputs/tracker/`), the change panel lists both change scenarios, a change is reverted before another is applied.

## Task 1: scenario, key and checks
`scenarios/change-rename-ticket/`, `control/expected.ts` (ticket branch and `order`), `strategy check-key`.

## Task 2: scorer, collect and recorder
The `order` point in `scripts/score.ts`, `role-runs.json` in `collect`, the recorder.

## Task 3: docs and tests
- `docs/mock-project-guide.md`: in "The change loop", the ticket-driven scenario, the order the owner follows (apply the change, run the watcher, the lead's strategy step, the analyst, the engineer's web step, the runner's live step) and the `order` point. `scenarios/README.md`: the new scenario. `docs/mock-project-decisions.md`: "Phase 7D-3". Report: `docs/mock-project-reports/phase-7d3.md`.
- Own tests with `change` and `ticket` (or `order`) in the file name, **at least 6**: the scenario files and the key check (good and bad), the watch window (TM-240 visible, TM-241 not), the perfect bundle scoring 100 with `order` earned, each way of losing `order` (wrong order, a missing role, a run before the change), the chat scenario unchanged, `collect` writing `role-runs.json`, a workspace flow with fake run records. Temporary folders only; leave nothing behind.

## Do not
- Change the chat scenario, the app change, the bench arena, the role briefs, the roster or the hooks.
- Put the answer key or the scorer into the workspace.
- Start a model, the real app or a stack.
