# PHASE 7D-1 REPORT

## Built

- **The change itself.** `control/registry.ts` knows a third kind, `change`; the
  registry gains `CHG-add-to-basket` (web, the eight cart/checkout cases, class
  `selector`) and the client-surface `caught_by_cases` rule applies to it. It is
  a backend flag like every registry id. `be/flags.ts` loads
  `surfaces.<s>.changes` next to the bug lists, so switching the scenario on
  really switches the app.
- **The web app.** `web/src/screens/Product.tsx` renders the Add to basket
  button (`data-testid="add-to-basket-button"`, text `Add to basket`) when
  `CHG-add-to-basket` is on and exactly today's button (`add-to-cart-button`,
  `Add to cart`) when it is off; both ids and labels are literal in the source,
  so the runner and `app-facts` list both. `add-to-cart-error-text` and the rest
  of the page are unchanged; the repository's own specs keep the old id (so they
  fail with the `selector` class while the change is on).
- **Scenarios.** `ScenarioFile.surfaces` has `changes`; `validateScenario` names
  an unknown id, `not a change: <id>` and a change placed in a bug list
  (`not a bug`). `scenarios/change-rename-chat/` is `baseline-clean` plus
  `surfaces.web.changes: [CHG-add-to-basket]` and a `general` chat overlay with
  8 messages (small talk, one real question, exactly one announcement naming
  `Add to basket` and `add-to-basket-button`, no instruction). Its answer key
  has every list empty, the baseline `forbidden` lines and the new `change:`
  block (`id`, `announced_in`, `old_test_id`, `new_test_id`, `new_label`,
  `affected_cases`).
- **The answer-key check.** `control/expected.ts` validates the change block:
  the id is a registry entry of kind change and is switched on by the scenario,
  `announced_in` is `chat`|`ticket`, both test ids exist in the web source,
  `affected_cases` equals the registry entry's `caught_by_cases` as a set, and
  the effective chat has a message naming the new test id. Each problem names the
  change block.
- **The workspace.** `scripts/workspace.ts` exports `listChanges`,
  `applyChange` and `revertChange` and adds the commands `changes [--json]`,
  `change-apply <scenario>` and `change-revert`. Applying rebuilds **only the
  workspace's `inputs/`** from a fresh arena of the change scenario (so the chat
  and tracker the agents read carry the news), records `change`/`changeAt` in
  the marker, and switches the app to that scenario (`scenario apply`; a backend
  that is not running is fine). Reverting rebuilds `inputs/` from the
  workspace's own scenario, switches the app back and restores the marker
  exactly. Every byte of `docs/`, `e2e/`, `runner/`, `app-facts/`, `results/`,
  `.runs/`, `scripts/` and `.claude/` stays. `refresh` while a change is applied
  clears the marker fields and says `the applied change was reset (the app was
  not touched: use change-revert first next time)`. `status`/`GET /api/workspace`
  carry `change: { name, at } | null`.
- **HTTP.** `GET /api/workspace/changes` returns the change scenarios and what
  is applied; `POST /api/workspace/change` `{ scenario }` applies (400 no
  workspace / not a change / already applied), `DELETE /api/workspace/change`
  reverts (400 nothing applied); both 409 while a role or bench run goes and need
  the control header.
- **The panel.** The Workspace tab shows the change loop after the steps and
  before the score: the state (`no change applied` / `applied: <name> (<time>)`),
  the line `applying a change updates the app and the chat; the cases, specs and
  run records stay`, a card per change scenario with its description and an
  apply button (disabled while a change is applied or a run goes), and a revert
  button (disabled while none is applied or a run goes). Actions re-render the
  panel.
- **Docs**: guide "The change loop" (what a change is, the example, the
  commands, what is replaced and what stays, the order of the role runs);
  `bugs/README.md` a `kind: change` section; `scenarios/README.md` the
  `surfaces.<s>.changes` key and the new scenario; `control/README.md` the three
  routes; `docs/mock-project-decisions.md` "Phase 7D-1".
- **Tests** (11, names contain `change`): `scripts/test/change-registry.test.ts`
  (3: the registry kind/entry and scenario validation; the flag on a temporary
  backend, on and off; both web ids and the unchanged repository specs),
  `scripts/test/change-scenario.test.ts` (2: the scenario files, the single
  announcement and the good block; every bad block named),
  `scripts/test/workspace-change.test.ts` (3: apply/revert byte for byte with the
  app state; refresh clearing the marker; the refusals),
  `control/test/change-api.test.ts` (2: no workspace/header/400s; apply, the
  already-applied refusal, the 409 during a role run and revert with a fake
  claude) and `control/test/change-browser.test.ts` (Playwright: the panel,
  apply, the files, the disabled apply button, revert). Temporary folders only;
  the only backend is a temporary one on a free port; no app, stack, real-spec
  browser or model is started.

## Verified

- `node --test` on the five new files: 11/11.
- `npm test`: 289/289 (was 278; +11; the 7A Workspace browser test flaked once under parallel load and passed alone and on the full re-run).
- `./scripts/privacy-check.sh`: OK (542 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks: `expected check change-rename-chat` passes and each bad block
  fails with a change problem; a temporary backend has
  `CHG-add-to-basket: true` (and nothing else) with the scenario applied and
  false without it; apply changes only `inputs/` and the marker, the team's
  files are byte-identical, the app state follows and revert restores the whole
  workspace byte for byte.

## Gate

- `./gates/run.sh 7d1` -> GATE PASSED: phase 7d1 (7/7: the registry and scenario
  validation; the flag and the web ids; the scenario, its announcement and its
  checked answer-key block; apply/revert with the team's work untouched; the
  refusals and refresh clearing the marker; the HTTP routes; the page, docs and
  own tests).
- Older gates, one at a time: 7c3, 7c2, 7c1, 7b2, 7b1, 7a, 7-0, 6d, 6c, 6b, 6a,
  5b, 5a, 4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 -> all GATE
  PASSED in one clean sweep.
- `npm test` -> 289/289; `./scripts/privacy-check.sh` -> OK (542 files scanned);
  `./scripts/hygiene.sh` -> HYGIENE: clean.

## Not verified

- No real app, stack, browser for a real spec or model was started; the backend
  is a temporary server on a free port. The web UI change itself was not opened
  in a browser (the flag path is covered by the source/ids test and the existing
  web unit suite).
- The repository's own e2e specs were deliberately not changed; with the change
  on they fail with `selector`, as the scenario intends (the live proof is 7C-2's
  step).

## Questions

- none.

## Decisions

- A change is a registry kind, switched by `surfaces.<s>.changes`, and announced
  by the team's own sources (here: one chat message); nothing tells the team what
  to do.
- Applying a change rebuilds only `inputs/`, records it in the marker and
  switches the app's scenario; the team's work stays byte for byte. Refresh
  clears the marker only (never re-applies or reverts).
- The answer-key `change` block is validated now and graded in 7D-2.
