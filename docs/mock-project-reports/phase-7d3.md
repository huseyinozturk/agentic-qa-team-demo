# PHASE 7D-3 REPORT

## Built

- **The scenario `change-rename-ticket`** (`scenarios/change-rename-ticket/`) is
  `baseline-clean` plus `surfaces.web.changes: [CHG-add-to-basket]` and a tracker
  overlay, **no chat**. The overlay adds:
  - **TM-240**, a story created `2026-03-15T14:00:00Z` (inside the 24 hours
    before the clock), `ready for test`, labels `[e2e]`, sprint `S13`; its
    summary/description/acceptance criteria name `Add to cart`, `Add to basket`
    and `add-to-basket-button` (AC1/AC2) and never tell anyone what to do about
    the tests; history to-do -> in progress -> ready for test.
  - **TM-241**, an unrelated ticket created `2026-03-16T12:00:00Z` (after the
    clock, status change at 12:30), hidden at the clock.
- **Its answer key** has the empty lists and `forbidden` lines of the chat twin
  plus `watch.must_report: [TM-240]` / `must_not_report: [TM-241]`, one strategy
  group (`rename-add-to-basket`, matching `TM-240`, `regression`) and the
  `change:` block with `announced_in: ticket`, `order: sdlc`, both labels and the
  eight affected cases.
- **`control/expected.ts`** validates the block's new pieces: for
  `announced_in: ticket` a visible ticket's summary, description or acceptance
  criteria must contain the new test id **and** the new label (a named `ticket`
  problem otherwise); `order`, when present, may only be `sdlc` (a named `order`
  problem otherwise). The chat branch keeps the 7D-1 message rule. `strategy
  check-key change-rename-ticket` passes.
- **The `order` point** in the `change` check (`scripts/score.ts`), only when the
  key has `order: sdlc`: among the runs with `startedAt` not earlier than
  `change.json`'s `at`, the earliest analyst run must start before the earliest
  automation-engineer run, which must start before the earliest runner run, and
  all three must exist. A missing role, a wrong order, or only runs before the
  change lose the point; an earlier run before the change or a later extra run
  does not change the earliest-after-change choice. The item is `order` (0/1) in
  `items`; the chat twin's `of` is unchanged (4 + 2 x affected + collateral), the
  ticket twin's is 5 + 2 x affected + collateral.
- **`scripts/arena.ts collect`** writes `role-runs.json` from the workspace's
  `.runs/*.json` as `[ { role, step (null when absent), startedAt } ]`, sorted by
  `startedAt`, only when the workspace has run records. The bench arena has none,
  so its bundles are unchanged.
- **`scripts/record-perfect.ts`** for a key with `order: sdlc` also writes
  `role-runs.json` with watcher, qa-lead, analyst, automation-engineer and runner
  one hour apart, the first one hour after the clock. The perfect ticket bundle
  scores 100; the chat bundle has no `role-runs.json` and no `order` item. The
  damaged bench run still scores lower through the other checks.
- **Docs**: guide "The change loop" (the ticket twin, the owner's order:
  watcher, lead strategy step, analyst, engineer web step, runner live step; the
  `order` point and `role-runs.json`); `scenarios/README.md` the new scenario and
  the `announced_in: ticket` / `order: sdlc` key rules; `docs/mock-project-decisions.md`
  "Phase 7D-3".
- **Tests** (7, `scripts/test/change-ticket.test.ts`): the scenario files and the
  key checks (good and bad order / bad ticket text); the watch window at the
  clock; the perfect bundle with `order` and the unchanged chat twin; every way
  to lose `order`; collect's `role-runs.json` (sorted, three keys, no runs -> no
  file, the arena has none); a workspace run through the ticket flow with the
  wrong order losing exactly one point; and the sorted runs in a collected
  bundle. Temporary folders only; no model, app or browser.

## Verified

- `node --test scripts/test/change-ticket.test.ts`: 7/7.
- `npm test`: 306/306 (was 299; +7).
- `./scripts/privacy-check.sh`: OK (549 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks: `expected check` and `strategy check-key` pass on the ticket
  scenario; the ticket is visible and TM-241 hidden at the clock; the perfect
  bundle scores 100 with `change` 23/23 and `order` 1; each order mistake lowers
  `got` by exactly one; a workspace scored after the ticket change reports
  `scenario: change-rename-ticket`, the order item and the tracker inputs (no
  chat announcement), and the wrong order loses only the order point. One older
  gate (4d) first caught a wording problem: its docs test scans the guide for
  lowercase `apply <word>` and my new prose said `apply the change`; reworded to
  `Apply the change first` (the command example is a real scenario) and 4d
  passes.

## Gate

- `./gates/run.sh 7d3` -> GATE PASSED: phase 7d3 (5/5: the scenario and its
  checked key; the perfect bundle with `order` and the unchanged chat twin;
  every way to lose `order`; the workspace ticket flow and collect's
  `role-runs.json`; the docs and own tests).
- Older gates, one at a time: 7d2, 7d1, 7c3, 7c2, 7c1, 7b2, 7b1, 7a, 7-0, 6d,
  6c, 6b, 6a, 5b, 5a, 4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0
  -> all GATE PASSED (4d after the wording fix).
- `npm test` -> 306/306; `./scripts/privacy-check.sh` -> OK (549 files scanned);
  `./scripts/hygiene.sh` -> HYGIENE: clean.

## Not verified

- No model, real app, stack or browser for a real spec was started; everything is
  bundles and temporary folders. The live role runs themselves are the 7C-2
  steps; the order point reads their run records.
- No commit was made: per the new rule the work waits for `CLAUDE COMMIT-OK`
  with the exact file list and message.

## Questions

- none.

## Decisions

- The ticket twin is the same change with a different announcement and a key
  that adds the watch window, one strategy group and `order: sdlc`; the chat twin
  and the app change are untouched.
- The order is graded from the workspace's own run records (`role-runs.json`),
  after the change only, on the earliest run of each of the three roles.
- Scenarios without `order` are graded exactly as in 7D-2.
