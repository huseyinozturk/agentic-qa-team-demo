# PHASE 7C-3 REPORT

## Built

- **`scripts/workspace.ts`** - scoring a workspace with the bench's own grading.
  - `scoreWorkspace()`: takes the scenario from the workspace marker, collects
    the workspace with `scripts/arena.ts collect` into a temporary bundle, runs
    `scripts/score.ts --scenario <name> --bundle <tmp>`, stores the card and
    removes the temporary bundle in a `finally` (also on failure). The workspace
    is **never written to** - not one byte (the 7A/7C-1/7C-2 gates' files are
    untouched; a byte-for-byte snapshot before/after is in the tests).
  - **Where the cards live:** `<workspace>.scores/` by default, or
    `QA_WORKSPACE_SCORES`. A scores folder inside the repository is refused
    (exit 2, like the workspace), and so is one inside the workspace (the roles
    could read it). Per score: `<id>.json` (the scorecard plus `id`, `at` and
    `workspaceScenario`) and `<id>.md` (the scorer's markdown card); ids look
    like `20261123-135917-9a33`, so names sort by time.
  - **EMPTY is not a pass:** when no check is applicable, or every applicable
    check earned 0, the stored card gets `score` 0, `verdict` `EMPTY` and the
    note `nothing the answer key asks for has been earned yet` (and the markdown
    card says the same). A workspace nobody worked in can never read as a pass.
  - `listScores()`: the history, newest first (by `at`, then id). `scoresDir()`
    is exported. `node scripts/workspace.ts score [--json]` prints
    `scored: <score> <verdict> (<id>)` or the stored card;
    `scores [--json]` prints one `<id>  <score>  <verdict>  <scenario>` line per
    score. No workspace is exit 2 with a message naming `init`.
- **`scripts/arena.ts`** - `collect` accepts a `.workspace.json` marker as well
  as `.arena` (the scoring path); `build` is untouched.
- **`control/ui/server.ts`** - `POST /api/workspace/score` (the usual
  `x-control-ui` header) is 400 without a workspace and 409 while a role or bench
  run goes, else 200 with the stored card; `GET /api/workspace/scores` returns
  the history (`[]` when none).
- **`control/ui/app.js`** - the score panel after the steps panel (`ui-ws-score`):
  the `ui-ws-score-run` button (disabled while a run goes), the newest card in
  `ui-ws-score-result` (`<score> / 100 - <verdict>`, one line per check), a
  `ui-ws-score-check-<name>` per check (`<name>: <got> of <of>` or
  `<name>: not applicable`) and `ui-ws-score-history` (one line per stored
  score). Scoring re-renders the panel without reloading the page. The panel
  shows only what the scorecard says; the answer key never reaches the page.
- **Docs**: `docs/mock-project-guide.md` "Scoring the workspace" (the commands,
  where the cards live and why outside, `QA_WORKSPACE_SCORES`, `EMPTY`);
  `control/README.md` the two routes; `docs/mock-project-decisions.md` "Phase
  7C-3".
- **Tests** (7, names with `workspace-score`): `scripts/test/workspace-score.test.ts`
  (4: a perfect workspace scores 100 PASS with the workspace byte-identical and
  the cards outside; an empty workspace is EMPTY 0 with the note and a lazy one
  scores lower; the history newest first, the no-workspace and in-repository
  refusals and `QA_WORKSPACE_SCORES`; no key/scorer/registry in the workspace
  and no scorecard in git), `control/test/workspace-score-api.test.ts` (2: the
  header/no-workspace/empty-history rules, the card, the history and the 409
  while a role run goes with a fake claude) and
  `control/test/workspace-score-browser.test.ts` (Playwright: score from the
  panel and see the card, a check line and the history). Temporary folders only;
  no model, app or stack is started.

## Verified

- `node --test` on the three new files: 7/7.
- `npm test`: 278/278 (was 271; +7; one unrelated scenario-authoring browser test flaked once under parallel load and passed alone and on the next full run).
- `./scripts/privacy-check.sh`: OK (533 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks: a workspace filled from the perfect bundle scores 100 PASS and
  its snapshot is unchanged; an empty workspace stores EMPTY/0 with the note; a
  lazy one scores below 100; two scores are listed newest first; a scores folder
  under the repository or inside the workspace is refused and nothing is
  created; the stored cards are outside the workspace and git sees none of them.

## Gate

- `./gates/run.sh 7c3` -> GATE PASSED: phase 7c3 (6/6: the perfect workspace and
  its untouched bytes; EMPTY and the lazy score; the history, the no-workspace
  and in-repository refusals; the answer key hidden; the HTTP routes; the page,
  docs and own tests).
- Older gates, one at a time: 7c2, 7c1, 7b2, 7b1, 7a, 7-0, 6d, 6c, 6b, 6a, 5b,
  5a, 4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 -> all GATE
  PASSED in one clean sweep.
- `npm test` -> 278/278; `./scripts/privacy-check.sh` -> OK (533 files scanned);
  `./scripts/hygiene.sh` -> HYGIENE: clean.

## Not verified

- No model, app, stack or real-spec browser was started; the app is not involved
  in scoring. Every test uses temporary folders and the scorecards stay next to
  them (removed with them).
- Scoring runs `collect` and `score` as child processes of the CLI/server (the
  same commands the owner would run), not as imported functions.

## Questions

- none.

## Decisions

- The grading is the bench's, unchanged: workspace -> temporary bundle ->
  `score.ts` against the scenario key; the temporary bundle is always removed.
- The cards live outside the workspace (sibling by default) and never in the
  repository; the roles must not be able to read their score.
- EMPTY (nothing earned) is score 0, never a pass; the `scores` history is newest
  first, and the page scores on demand without reloading.
