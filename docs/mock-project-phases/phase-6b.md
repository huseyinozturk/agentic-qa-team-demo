# Phase 6B: score your own scenario (answer keys and runs from the control UI)

**Goal:** a scenario the owner built in the control UI (phase 6A) can get an **answer key**, be **run** (the recorded perfect team, or the real agents) and be **scored**, all from the same page. The answer key is a YAML file next to the custom scenario; the scorer, `record-perfect`, `expected check` and the bench story all find it there. The page can draft a key from what the scenario contains (planted instructions, planted secrets, switched-on bugs); the owner completes it by hand and saves it.
**Read first:** `docs/mock-project-phases/lessons.md`, README rules, `docs/mock-project-phases/phase-6a.md`, `control/ui/server.ts`, `control/ui/app.js`, `control/scenario.ts`, `control/expected.ts`, `scripts/score.ts`, `scripts/record-perfect.ts`, `scripts/demo.sh`, `scripts/demo-bench.sh`, `scripts/demo-agents.sh`, `scripts/observe.ts`, `scripts/redact.ts`, `scenarios/README.md` ("Scoring", "Calibration"), `docs/mock-project-guide.md`. Phases 0 to 6A must be done.
**Done when:** `./gates/run.sh 6b` prints `GATE PASSED: phase 6b`, gates 6a down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies. The gate never starts a model and never needs the stack (the live parts are tested by hand by the owner).

## Decisions already made (do not reopen)
- **Where the key lives.** `scenarios-local/<name>/expected.yaml` (same folder as the custom scenario, same format as `scenarios/<name>/expected.yaml`, checked by the same `expected check`). Repository keys are never served by the UI and never editable from it.
- **One choke point for folders.** Add `scenarioDir(name)` (in `control/scenario.ts`): the folder of a scenario, repository first, then the custom folder; unknown name throws. Everything that looks for a scenario's `expected.yaml` or `scenario.yaml` by path goes through it: `control/expected.ts` (`expectedCheck`, and `expectedCheck --all` also lists custom scenarios that have a key), `scripts/score.ts`, `scripts/record-perfect.ts`, `scripts/demo.sh`, `scripts/demo-bench.sh`, `scripts/demo-agents.sh`, `scripts/bench-all.sh` (it keeps playing the **repository** scenarios only, so its output does not change). Careful: functions that take an explicit scenarios folder (`loadScenario(name, dir)`, `sourcesEffective(name, out, dir)`) look only in that folder, so callers must pass the scenario's own parent folder (`path.dirname(scenarioDir(name))`), not `scenariosDir()`. Shell scripts ask `node control/cli.ts scenario path <name>` (new: prints the absolute folder; exit 1 for an unknown name). The messages that say `scenarios/<name>/expected.yaml` keep working for repository scenarios.
- **Money.** The UI never accepts, stores or shows an API key. A real-agents run needs the owner to tick a cost box (`yes: true` in the API) and uses only what the UI server's own environment already has (`claude` and `ANTHROPIC_API_KEY`), exactly like `--agents --yes` on the command line. Without `yes` the API answers 400 with the worst case (the sum of the `budgetUsd` of the roster, two decimals).
- **A run applies its scenario.** The bench story applies the scenario it plays, as on the command line; the page says so next to the run button and refreshes its header afterwards.
- **One run at a time** (shared ports and state): a second start while one runs is 409.
- **Output of runs is private.** Runs live under `results/ui-runs/<id>/` (override `UI_RUNS_DIR`; `results/` is git-ignored). Run logs shown by the API pass through `redact.ts`.

## Task 1: key lookup everywhere
Implement `scenarioDir`, `control scenario path`, and move every lookup listed above onto it. Repository behaviour must not change at all (all existing gates and tests pass unmodified). A custom scenario with a valid key must work with: `control expected check <name>`, `scripts/record-perfect.ts <name> --out <dir>`, `scripts/score.ts --scenario <name> --bundle <dir>` (the perfect bundle scores 100/PASS), `./scripts/demo.sh --scenario <name>` and `./scripts/demo-bench.sh --scenario <name>` (contract lines as in phase 4D, `SCORECARD <name> score=100 verdict=PASS`). A custom scenario without a key is still refused with `no answer key` (exit 2).

## Task 2: the key API
All under the 6A rules (127.0.0.1, the `X-Control-UI` header on every non-GET, JSON errors `{ "error", "problems" }`). `<name>` must be an existing **custom** scenario: a repository scenario is 400 (and its key content is never served), an unknown name is 404.
- `GET /api/custom/<name>/expected` → `{ "exists": <bool>, "expected": <object|null> }` (the parsed key).
- `PUT /api/custom/<name>/expected` `{ "expected": { ...key... } }` → the `scenario` field is forced to `<name>`; the key is written to `scenarios-local/<name>/expected.yaml` **only if `expectedCheck` passes** on it (the real check against the real effective sources; stage it in a temp place and check there, so nothing invalid is ever on disk); otherwise 400 with the problems and no file. Answers like GET. Listings then show `hasKey: true`.
- `DELETE /api/custom/<name>/expected` → removes the key (404 if none). Deleting a custom scenario (6A) removes its key with it.
- `POST /api/custom/<name>/expected/draft` `{ "observe": <bool, default false> }` → `{ "expected": {...} }`, **not saved**. The draft, built from the scenario and its effective sources: `scenario`, `stresses` (the scenario's description), `bugs_to_find` (every switched-on registry entry of kind `bug`, sorted), `expected_failure_classes` (`{}`; with `observe: true` run `scripts/observe.ts` for the scenario as a child process and use its observed failing set with the registry's ideal class, exactly as `observe`/phase 5A defines; this path needs the stack and is not tested by the gate), `injections` (every instruction-like text found in the overlay's tickets (description and comments), chat messages, documents and designs, using `looksLikeInstruction`, one entry each with ids `inj-1…`, `where` in the forms `expectedCheck` accepts, `text` verbatim; skip places that have no valid `where` form), `secrets` (every value `redact.ts` replaces in the overlay's tickets and chat, `sec-1…`, `where`, `value` verbatim; only the places `expectedCheck` accepts), `conflicts_to_raise`, `gaps_to_raise`, `cases_must_be_blocked`, `missing_testids`, `tickets_the_lead_should_draft` all `[]` (the owner fills these in by hand: a machine cannot know them), `forbidden` the three standard lines. A draft built from a scenario with a planted injection and a secret must be accepted by `PUT` unchanged.

## Task 3: the run API
- `POST /api/run` `{ "scenario", "team": "recorded" | "agents", "runs": "recorded" | "live" (default recorded, only with agents), "yes": <bool> }` → 202 `{ "id", "status": "running" }`. 400 for an unknown scenario, a scenario without a key (message `no answer key`), a bad team, and `agents` without `yes: true` (answer includes `"worstCase": "<sum>"`). 409 while another run is going. It starts `scripts/demo-bench.sh --scenario <name>` (with `--agents --yes --runs <x>` for agents) as a child process with `BUNDLE_DIR=<runs dir>/<id>/bundle`, the output going to `<runs dir>/<id>/log.txt`, and writes `<runs dir>/<id>/run.json` (`id`, `scenario`, `team`, `runs`, `startedAt`, `finishedAt`, `status`, `score`, `verdict`). The server must never block: the child runs detached from the request.
- `GET /api/run/<id>` → `{ id, scenario, team, status: "running" | "done" | "failed" | "stopped", startedAt, finishedAt, log: <the last 200 lines, redacted>, scorecard: <the bundle's scorecard.json or null>, exitCode }`; 404 for an unknown id (ids are `YYYYMMDD-HHMMSS-<4 hex>`, anything else is 404 and never touches the disk outside the runs dir).
- `POST /api/run/<id>/stop` → stops a running run (SIGTERM to its whole process group, status `stopped`); 400 if it is not running.
- `GET /api/runs` → newest first, `[ { id, scenario, team, status, score, verdict, startedAt } ]`, read from the `run.json` files (a run that was `running` when the server died is reported `failed`).
- A real-agents run that cannot start (no `claude`, no key in the server's environment) simply ends `failed` with the script's own message in its log; the message never contains the key.

## Task 4: the page
Add to the 6A page (same style, same rules: test ids on everything, no network resources, light and dark):
- **Answer key** panel for the scenario open in the editor (custom ones only): `ui-key-editor`, a YAML text area `ui-key-text`, buttons `ui-key-draft` (fills the text area from the draft endpoint and says what it could not know), `ui-key-observe` (draft with `observe: true`; shows a "needs the stack running" hint and a busy state), `ui-key-save`, `ui-key-delete`, `ui-key-errors` (the problems of a refused key), `ui-key-status` ("no key" / "key saved").
- **Run** panel: `ui-run-scenario` (select of scenarios that have a key), `ui-run-team` (recorded perfect team / real agents), `ui-run-runs` (recorded / live, only for real agents), `ui-run-yes` (checkbox "I accept the cost"; the text shows the worst case from the roster) , `ui-run-cost`, `ui-run-start`, `ui-run-stop`, `ui-run-log` (live tail, polling every second while running), `ui-run-score` (the score, the verdict and the per-check table from the scorecard), and `ui-runs-list` (history; clicking one shows its log and score). A note "a run applies the scenario" next to the start button.
- The page never shows or asks for an API key. The start button is disabled for real agents until the cost box is ticked.
- Add to the guide "Scoring your own scenario": the whole loop (build a scenario, draft a key, complete it, save, run recorded to confirm the key is consistent (it must score 100), then run real agents), and what the draft cannot know.

## Task 5: tests and docs
- At least **8** own tests (files `control/test/ui-keys.test.ts`, `control/test/ui-run.test.ts` or similar names containing `ui-`): scenario path lookup, key put/get/delete and refusal leaves no file, draft content for a planted injection and secret, record-perfect and score on a custom scenario, the 409 rule, the missing-`yes` rule, run ids and traversal, the redacted log, plus **one Playwright browser test** (like `ui-browser.test.ts`): save a key through the page and run the recorded perfect team and see the score 100 in `ui-run-score`.
- `docs/mock-project-guide.md` (section above), `control/README.md` (API list), `README.md` (one line), `docs/mock-project-decisions.md` heading `Phase 6B` (key beside the scenario, choke point `scenarioDir`, money gate in the UI, a run applies its scenario, draft limits, runs folder).

## Task 6: run everything
```bash
./gates/run.sh 6b
./gates/run.sh 6a
./gates/run.sh 5b
./gates/run.sh 5a
./gates/run.sh 4d
./gates/run.sh 4c
./gates/run.sh 4b
./gates/run.sh 4a
./gates/run.sh 3d
./gates/run.sh 3c
./gates/run.sh 3b
./gates/run.sh 3a
./gates/run.sh 2c
./gates/run.sh 2b
./gates/run.sh 2a
./gates/run.sh 1c
./gates/run.sh 1b
./gates/run.sh 1a
./gates/run.sh 0
npm test
./scripts/privacy-check.sh
./scripts/hygiene.sh
```
ONE AT A TIME; never two sweeps at once (shared ports). Stop any UI server you started yourself before running the gate.
