# PHASE 7D-2 REPORT

## Built

- **The answer key** gains `old_label: Add to cart` in the `change:` block;
  `expected check` requires `old_label` and `new_label` to be non-empty strings
  and different (naming the label problem).
- **The scorer check `change`, weight 20** (`scripts/score.ts`), applicable only
  when the key has a `change:` block **and** the bundle carries `change.json`
  (otherwise not applicable, so it is out of the score like every other
  not-applicable check). Its `got`/`of` is the sum of 0/1 points, all visible in
  `items` on the card:
  - `watch`: `watch.md` names the new label or the new test id (case-insensitive);
  - `lead`: `review.md` or `tickets-to-file.json` does;
  - `cases_new`: a line in `cases/` does;
  - `cases_fresh`: that and no case line is stale (a line with the old label/id
    and neither new one);
  - `spec:<case>` for every affected case: its spec (the `// case:` header in the
    first five lines) has the new id and not the old, or it calls
    `addToCartViaUi` and the copied `e2e-web/support.ts` has the new id and not
    the old;
  - `verified:<case>`: the last live record of that case with `startedAt` not
    before `change.json`'s `at` has `ok: true` (recorded runs do not count);
  - `collateral`: every unaffected spec and every case listed in the baseline is
    still there with the same sha (`{ got, of }`; the helper files never count).
  The scorecard markdown never quotes what matched; only the point names and
  numbers are in the card.
- **`scripts/arena.ts collect`** gains the optional `--baseline <file>`: it
  copies the arena/workspace's `e2e/web/*.ts` flat into the bundle's `e2e-web/`,
  writes `change.json` `{ name, at }` when the workspace marker has an applied
  change, and copies the baseline as `change-baseline.json`. The bench arena has
  none of these, so its bundles are unchanged.
- **`scripts/workspace.ts`**: `change-apply` writes `change-baseline.json`
  **outside** the workspace, in the scores folder (`scoresDir()`; a folder in
  the repository or in the workspace is refused): `{ name, at, files: { path:
  { sha256, case } } }` for the specs and cases as they were at that moment;
  `change-revert` removes it. Nothing inside the workspace but `inputs/` and the
  marker moves. `scoreWorkspace` uses `marker.change ?? marker.scenario` as the
  key scenario and passes the baseline to collect; the stored card keeps
  `workspaceScenario` (the marker's scenario) and `scenario` (the key used). A
  workspace with a change applied and nothing earned is still `EMPTY`.
- **`scripts/record-perfect.ts`**: a key with a `change:` block produces the
  perfect post-change bundle from the key only - `change.json` at the clock, a
  baseline with one unaffected spec (`auth-001`) and one unaffected case
  (`profile.md`, both present in the bundle), a fixed spec per affected case, a
  fixed helper, live passing records after the clock, watch/review lines naming
  the new button and a case line using the new label (mentioning the old label
  alongside it is not stale).
- **The score panel** renders the `change` check's `items`, one line each
  (`ui-ws-score-item-<name>` with non-alphanumerics replaced by `-`; `<name>: 1`
  / `0`, `collateral: <got> of <of>`).
- **Docs**: guide "How a change is graded" (the point table, the baseline and
  why it is outside); `scenarios/README.md` the `change:` block with
  `old_label`/`new_label`; `docs/mock-project-decisions.md` "Phase 7D-2".
- **Tests** (10, `scripts/test/change-score.test.ts`): the perfect bundle and
  every item; not applicable without `change.json` or a key block; each lost
  point (watch, lead, cases missing, stale, spec old/missing, helper rule,
  verified failing/old/recorded, collateral changed/deleted); collect's
  `e2e-web/`, `change.json`, baseline and the unchanged arena bundle; and the
  workspace baseline written by apply, removed by revert, and the change key
  used when scoring. Temporary folders only; no model, app or browser.

## Verified

- `node --test scripts/test/change-score.test.ts`: 10/10.
- `npm test`: 299/299 (was 289; +10).
- `./scripts/privacy-check.sh`: OK (544 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks: the perfect change bundle scores 100 with `change` 22/22; removing
  `change.json` leaves the check not applicable and the score at 100; each
  mistake lowers `got` by exactly one (or two for the cases); a workspace scored
  with a change applied reports `scenario: change-rename-chat` and
  `workspaceScenario: baseline-clean`, and after a revert the change check is not
  applicable.

## Gate

- `./gates/run.sh 7d2` -> GATE PASSED: phase 7d2 (7/7: the key's labels; the
  perfect bundle; every kind of lost point; the applicability rules; collect and
  the workspace baseline; scoring with the change key; the panel items, docs and
  own tests).
- Older gates, one at a time: 7d1, 7c3, 7c2, 7c1, 7b2, 7b1, 7a, 7-0, 6d, 6c, 6b,
  6a, 5b, 5a, 4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 -> all
  GATE PASSED in one clean sweep.
- `npm test` -> 299/299; `./scripts/privacy-check.sh` -> OK (544 files scanned);
  `./scripts/hygiene.sh` -> HYGIENE: clean.

## Not verified

- No model, real app, stack or browser for a real spec was started; everything is
  bundles and temporary folders.
- The grading reads what the roles left in the workspace; the live role runs
  themselves are 7C-2's steps.

## Questions

- none.

## Decisions

- A change is graded from artifacts only (watch/review/cases/specs/runs plus the
  baseline), with one point per place; the baseline lives outside the workspace
  because the roles must not read their own score or the list of untouched files.
- Scenarios without a `change` block are unchanged; the check is present but not
  applicable in `--scenario` mode and absent from the legacy form unless the key
  has the block.
- The perfect recorder and the workspace scorer work from the key/baseline, never
  from hard-coded ids.
