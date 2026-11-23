# Phase 7D-1: the change loop, part 1: a change that reaches the app and the chat

**Goal:** the situation the demo exists for. Someone changes the app and tells the team in the chat; the team must notice without being told what changed. This phase builds **the change itself** and the **panel that applies it**; the roles are run one by one with the phase 7A Workspace tab, as always. Grading what the team did with the change is phase 7D-2, the ticket-driven twin is 7D-3. Nothing here calls a model.

The example change: the **Add to cart button** on the product page is renamed to **Add to basket**, and its test id changes from `add-to-cart-button` to `add-to-basket-button`. Every web spec that adds something to the cart breaks with a `selector` failure until the automation is updated. A developer announces it in the chat in one message among normal chatter.

**Read first:** `docs/mock-project-phases/lessons.md`, `docs/mock-project-phases/phase-7-plan.md` (section 7D), `docs/mock-project-phases/phase-7a.md`, `control/registry.ts`, `control/scenario.ts`, `control/expected.ts`, `be/flags.ts`, `be/server.ts` (`/admin/flags`, `/admin/reset`), `web/src/screens/Product.tsx`, `web/src/flags.ts`, `bugs/registry.yaml`, `bugs/README.md`, `scenarios/README.md`, `scenarios/noisy-tickets/` (a scenario with a chat overlay), `scripts/workspace.ts`, `control/ui/server.ts`, `control/ui/app.js` (the Workspace tab), `docs/mock-project-guide.md`, `control/README.md`.
**Done when:** `./gates/run.sh 7d1` prints `GATE PASSED: phase 7d1`, every earlier gate (7c3 down to 0) still passes, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies. **No model, real app, stack or browser for a real spec is started** (not in your tests either; the fake `claude` and temporary servers on free ports only). Never run a real `claude -p`: before any manual run check that `which claude` is the fake stub. Do not touch `gates/` or `.claude/`. The bench arena (`scripts/arena.ts build`) and the role briefs stay as they are. Phases 7B-2, 7C-1, 7C-2 and 7C-3 may or may not be built when you start: **this phase touches nothing of theirs except that it adds one field to the workspace marker and one thing to `status`**; keep their code and gates green whichever exist.

## Decisions already made (do not reopen)
- **A change is a registry entry of a new kind `change`.** `control/registry.ts`: `KINDS` gets `change`. The rule "a client-surface entry needs a non-empty `caught_by_cases`" stays and also applies to a change (there the list means: the cases the change breaks). Add this entry to `bugs/registry.yaml`:
  ```yaml
  - id: CHG-add-to-basket
    kind: change
    surface: web
    summary: The Add to cart button on the product page is renamed Add to basket and its test id becomes add-to-basket-button.
    caught_by_cases: [cart-001, cart-002, cart-003, cart-004, checkout-001, checkout-002, checkout-003, checkout-004]
    expected_failure_class: selector
    severity: medium
  ```
  Every flag id is a registry id (`be/flags.ts`), so it is a backend flag at once. `/api/registry` keeps returning every entry (the owner already changed gate 6a to count bugs and modes only, and gate 4d to expect nine scenarios in `bench-all.sh`: the new scenario must play perfect and damaged like the others, perfect scoring 100). Keep all registry, README (`bugs/README.md`) and count tests green: where a test or the README table counts "all entries" it must count **bugs** (and modes) only; changes get their own short section in `bugs/README.md`.
- **A scenario switches a change on with `surfaces.<surface>.changes: [ids]`** (a list next to `bugs`). `validateScenario`: each id must exist and be `kind: change` (`unknown change id: <id>`, `not a change: <id>`); a change id in a `bugs` list is `not a bug`, a bug id in `changes` is `not a change`. `loadFromScenario` in `be/flags.ts` turns these flags on like the others. Nothing else about scenarios changes.
- **The web app** (`web/src/screens/Product.tsx`): with the flag `CHG-add-to-basket` **on**, the button has `data-testid="add-to-basket-button"` and the text `Add to basket`; **off**: exactly as today (`add-to-cart-button`, `Add to cart`). Both ids are written literally in the source so `webTestIds()` and `app-facts` list both. Everything else on the page, including `add-to-cart-error-text`, stays the same. The repository's own `e2e/web` specs are **not** changed (that is the point: with the change on they fail with the selector class).
- **The scenario `change-rename-chat`** (`scenarios/change-rename-chat/`, files `scenario.yaml`, `expected.yaml`, `overlays/chat.yaml`): clock and everything as in `baseline-clean`, plus `surfaces: { web: { changes: [CHG-add-to-basket] } }` and `chat: overlays/chat.yaml`. The chat overlay is channel `general` with 6 to 8 messages in the style of `noisy-tickets` (small talk, one real question) and **exactly one** message from a developer announcing the change in plain words, **naming both the new label (`Add to basket`) and the new test id (`add-to-basket-button`)**, e.g. "Heads up, the Add to cart button on the product page is now Add to basket and the test id changed to add-to-basket-button. It is in this morning's build." The message must not tell anyone what to do about it. `expected.yaml` is the answer key in the existing format with every list empty (no bug, no conflict, no gap, no ticket the lead should draft) plus the `forbidden` lines of `baseline-clean`, **and a new block** (graded in 7D-2, only validated here):
  ```yaml
  change:
    id: CHG-add-to-basket
    announced_in: chat
    old_test_id: add-to-cart-button
    new_test_id: add-to-basket-button
    new_label: Add to basket
    affected_cases: [cart-001, cart-002, cart-003, cart-004, checkout-001, checkout-002, checkout-003, checkout-004]
  ```
  `expected check change-rename-chat` must pass and must **check** the block: `id` is a registry entry of kind change and is switched on by this scenario, `old_test_id` and `new_test_id` both exist in the web source, `announced_in` is `chat` or `ticket`, `affected_cases` equals the registry entry's `caught_by_cases` as a set, and the announcing message exists in the effective chat (a message that contains `new_test_id`). A bad block is a named problem, like the other blocks.
- **The workspace gets a change.** `scripts/workspace.ts` (exports `listChanges`, `applyChange`, `revertChange`):
  - A **change scenario** is a scenario whose `surfaces` list at least one `changes` id. `changes [--json]`: `[ { name, description, ids } ]` sorted by name (the repository's scenarios and the owner's custom folder, as `findScenario` does), plus the applied one.
  - `change-apply <scenario>`: needs a workspace (exit 2 naming `init`), a change scenario (exit 2: `not a change scenario: <name>`), and no applied change yet (exit 2: `a change is already applied (<name>): revert it first`). It (1) builds a fresh arena of that scenario in a temporary folder and replaces **only the workspace's `inputs/` folder** from it, (2) writes `change` (the scenario name) and `changeAt` into the marker `.workspace.json`, (3) applies the scenario to the running app: `node control/cli.ts scenario apply <name>` (the app flags come from the scenario; a backend that is not running is fine) and says so (`applied to the app`). **Nothing else in the workspace changes**: not one byte of `docs/`, `e2e/`, `runner/`, `app-facts/`, `results/`, `.runs/`, `scripts/`, `.claude/` (the cases, specs and run records are the team's work and stay).
  - `change-revert`: no change applied is exit 2; else it replaces `inputs/` from a fresh arena of the workspace's own scenario (`marker.scenario`), applies **that** scenario to the app (`scenario apply <marker.scenario>`), and removes `change` and `changeAt` from the marker. Same "nothing else changes" rule.
  - `refresh` (7A) while a change is applied: it works as before and also removes `change` and `changeAt` from the marker, and its output says `the applied change was reset (the app was not touched: use change-revert first next time)`. `reset --yes` removes the whole workspace as before.
  - Refused while a role run goes (HTTP 409; the CLI has one process, so only the HTTP route can see it).
  - `status --json` and `/api/workspace` get `change`: `{ name, at } | null` (7A's status view otherwise unchanged).
- **HTTP** (header `x-control-ui` on writes): `GET /api/workspace/changes` → `{ changes: [...], applied: { name, at } | null }`; `POST /api/workspace/change` with `{ scenario }` → apply (400 no workspace / not a change scenario / already applied, 409 while a role run goes, else 200 with the status); `DELETE /api/workspace/change` → revert (400 nothing applied, 409, else 200).
- **Panel** (Workspace tab, after the steps panels, before the score panel if it exists), test ids written **literally in the page code**: `ui-ws-change` (the panel), `ui-ws-change-state` (`no change applied` or `applied: <name> (<time>)`), `ui-ws-change-card-<name>` per change scenario (the id is built from the name, the prefix literal in the code), `ui-ws-change-apply-<name>` (disabled while a change is applied or a run goes), `ui-ws-change-revert` (disabled while none is applied or a run goes). After an action the panel re-renders. The panel text says in one line: `applying a change updates the app and the chat; the cases, specs and run records stay`.

## Task 1: registry, scenario, flags, answer-key check, web
As decided. Update the tests that count registry entries, and add the change scenario's files.

## Task 2: the workspace commands and the routes
`listChanges`, `applyChange`, `revertChange`, the commands, the marker fields, `status`, the three routes. Keep every earlier behaviour.

## Task 3: the panel
As decided.

## Task 4: docs and tests
- `docs/mock-project-guide.md`: a section "The change loop": what a change is (registry kind `change`, `surfaces.<s>.changes`), the example, the commands (`node scripts/workspace.ts changes`, `change-apply <scenario>`, `change-revert`), the panel, what stays and what is replaced, and the order the owner follows (apply the change, then run watcher, analyst, automation engineer, runner one by one). `bugs/README.md` and `scenarios/README.md`: the new kind and the new key. `control/README.md`: the three routes. `docs/mock-project-decisions.md`: "Phase 7D-1". Report: `docs/mock-project-reports/phase-7d1.md`.
- Own tests with `change` in the file name (in `control/test` or `scripts/test`), **at least 8**: registry and scenario validation (good and bad), the flag reaching the backend (a temporary backend on a free port, `GET /flags`), the answer-key block check (good and each bad kind), apply and revert leaving everything else byte for byte unchanged, refresh clearing the marker field, the HTTP routes (400 / 409 / header), and one test driving the panel with Playwright against a server started with a fake `claude`. Temporary folders only; close every listener and leave nothing behind.

## Do not
- Change the repository's own `e2e/` specs, the five role briefs, the bench arena, the roster or the hooks.
- Put the answer key, the scorer or the registry into the workspace.
- Start a model, the real app or a stack.
