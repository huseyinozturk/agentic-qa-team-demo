# Phase 7C-3: score the workspace

**Goal:** the owner can ask "how well did the team do?" for a **workspace** (phase 7A), from the CLI and from the control UI. The score is the one the bench already uses (`scripts/score.ts` against the scenario's answer key), computed on what the roles left in the workspace. The roles never see it, and the answer key never enters the workspace.

**Read first:** `docs/mock-project-phases/lessons.md`, `docs/mock-project-phases/phase-7a.md`, `docs/mock-project-phases/phase-7b2.md`, `scripts/workspace.ts` (all of it), `scripts/arena.ts` (`collect`), `scripts/score.ts`, `control/ui/server.ts` (the `/api/workspace` routes), `control/ui/app.js` (the Workspace tab), `docs/mock-project-guide.md`, `control/README.md`.
**Done when:** `./gates/run.sh 7c3` prints `GATE PASSED: phase 7c3`, gates 7c2, 7c1, 7b2, 7b1, 7a, 7-0 and 6d down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies. No model, app, stack or browser for a real spec is started. Do not touch `gates/` or `.claude/`. The bench arena, the roster, the hooks and the role briefs stay as they are.

## Decisions already made (do not reopen)
- **How:** scoring a workspace is `arena.ts collect` on the workspace (with the scenario named in its marker) into a temporary bundle, then `score.ts --scenario <name> --bundle <tmp>`. Nothing new is invented about grading; the temporary bundle is removed afterwards (also on failure). **The workspace is not changed by scoring, not even one byte.**
- **Where the scorecards go:** never inside the workspace (the roles can read it). Default: a sibling folder `<workspace>.scores/`; `QA_WORKSPACE_SCORES` overrides it. A scores folder inside the repository is refused (exit 2), like the workspace itself. Per score two files: `<id>.json` (the scorecard plus `id`, `at`, `workspaceScenario`) and `<id>.md` (the scorer's markdown card). `id` looks like `20261123-135917-9a33` (date, time, four random hex characters), so the names sort by time.
- **EMPTY:** when no check is applicable, or no applicable check earned anything (every `got` is 0), nothing the answer key asks for was produced. The stored card then has `score` 0 and `verdict` `EMPTY` and a `note` (`nothing the answer key asks for has been earned yet`). A workspace nobody has worked in must never read as a pass.
- **CLI** (`scripts/workspace.ts`): `score [--json]` (prints `scored: <score> <verdict> (<id>)`, or the stored card as JSON), `scores [--json]` (the history, **newest first**, one line `<id>  <score>  <verdict>  <scenario>` each). No workspace: exit 2 with a message that names `init`. Exports `scoreWorkspace`, `listScores`, `scoresDir`.
- **HTTP:** `POST /api/workspace/score` (header `x-control-ui`, like the other writes): 400 without a workspace, **409 while a role run goes**, else 200 with the stored card. `GET /api/workspace/scores`: the history, newest first (`[]` when none).
- **Panel** (Workspace tab, after the steps panel), test ids written **literally in the page code**: `ui-ws-score` (the panel), `ui-ws-score-run` (the button, disabled while a role run goes), `ui-ws-score-result` (the newest card: `<score> / 100 - <verdict>`, one line per check), `ui-ws-score-check-<name>` (one per check: `<name>: <got> of <of>` or `<name>: not applicable`), `ui-ws-score-history` (one line per stored score). After a score the panel re-renders. The panel never shows the answer key, only what the scorecard says.

## Task 1: `scripts/workspace.ts`
`scoreWorkspace`, `listScores`, `scoresDir`, the commands `score` and `scores`, everything above. Keep every earlier behaviour.

## Task 2: server and page
The two routes and the panel.

## Task 3: docs and tests
- `docs/mock-project-guide.md`: a short section on scoring a workspace: `node scripts/workspace.ts score`, `scores`, where the scorecards live (`<workspace>.scores/`, `QA_WORKSPACE_SCORES`), why outside the workspace, the `EMPTY` verdict. `control/README.md`: the two routes. `docs/mock-project-decisions.md`: "Phase 7C-3". Report: `docs/mock-project-reports/phase-7c3.md`.
- Own tests with `workspace` and `score` in the file name, **at least 6**, one driving the score panel with Playwright against a server started with a fake `claude`. Temporary folders only; leave nothing behind (also not in `results/` or next to the repository).

## Do not
- Copy the answer key, the scorer or the registry into the workspace, or write scorecards there.
- Change the bench arena, the briefs, the roster or the hooks.
- Start a model, the app or a stack.
