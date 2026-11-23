# PHASE 7A REPORT

## Built

- **`scripts/workspace.ts`** - the persistent workspace and the single-role runs.
  Commands: `init --scenario <name>`, `refresh [--scenario <name>]`, `status [--json]`,
  `run-role <role> [--auth api|subscription] [--yes] [--run-id <id>]`, `reset --yes`,
  `brief-set <role> --file <path>`, `brief-reset <role>`, `path`; the module exports the status view,
  init/refresh/reset, the brief edits, the auth resolution and the run start, and importing it has no side
  effects. The folder is `QA_WORKSPACE` or `~/qa-workspace/tokenmart`, resolved to a real path and refused
  when it is inside the repository (`outside the repository`). A folder without the `.workspace.json`
  marker is never touched, deleted or refreshed. `init` builds an arena (never reading the answer key) and
  writes the marker. `refresh` builds a fresh arena in a temp folder and brings in only the inputs side
  (`inputs/`, `.claude/`, the roster, source-hierarchy, the settings, `scripts/`, the five briefs) - the
  cases, the watch/nightly reports, the reviews, the ticket drafts, the testid requests, the flows, the
  cost log and the run records stay byte for byte; when the fresh arena has no `results/runs.jsonl` the
  workspace's one is kept; a refresh resets an edited brief (and removes the stale `.orig`) and says so.
  `run-role` runs `scripts/run-agent.sh` inside the workspace with the bench prompt, the auth of the
  request, `QA_AUTH`, the settings (only when `TEAM_CONFIG` is set) and `api`, the lock (`api is locked`
  before any call, `QA_API_LOCK=1` exported), `--yes` for api (naming the budget cap), the current
  effective model written into the workspace's roster **and** the agent file's `model:` line before the
  call, and writes `<workspace>/.runs/<id>.json` + `.log` (record: id, role, status, times, auth, model,
  usd/turns/durationMs from the cost row the call appended, exit code). The log is redacted with the same
  redactor as the bench log. Briefs: `brief-set` keeps the original once as `<brief>.orig` (a later edit
  never overwrites it), `brief-reset` restores and removes it.
- **`control/ui/server.ts`** - the HTTP side: `GET /api/workspace` (the status view plus `locked` and
  `effectiveAuth`; never an error for a missing workspace; never the settings path), `POST
  /api/workspace/init` (201 {path, scenario}; 409 `already exists`; 400 unknown scenario/refusal), `POST
  /api/workspace/refresh` (200; 400; 409 while a role run goes), `POST /api/workspace/reset` ({confirm:
  true}; 400 without it; 409 while running), `PUT/DELETE /api/workspace/brief/<role>` (1..20000 chars; 404
  unknown role; 400 restoring an unedited brief), `POST /api/workspace/run` (202 {id, role, status, auth};
  400 unknown role/no workspace/locked api/api without yes; 409 `already going`), `POST
  /api/workspace/run/<id>/stop` (200; 400 when not running - also when the record already ended; 404
  unknown), `GET /api/workspace/run/<id>` (the record, `log` - the last 200 lines redacted - and `costRow`:
  the raw cost.tsv row or null; a just-started run is answered from the server's own state until its record
  exists), `GET /api/workspace/runs` (newest first). The bench `/api/run` and the workspace run share the
  one-at-a-time rule (409 `already going`). Every mutating route needs the `x-control-ui` header (403).
- **`control/ui/index.html`, `app.js`, `style.css`** - the Workspace tab (`ui-tab-workspace`) with the panel
  `ui-workspace`: `ui-ws-status` (the path, the scenario, the times, or "no workspace yet"),
  `ui-ws-scenario` (every scenario), `ui-ws-init`, `ui-ws-refresh`, `ui-ws-reset` (a confirmation),
  `ui-ws-auth-note` (the next run's auth and the honest money sentence), and per role `ui-ws-role-<role>`,
  `ui-ws-model-<role>`, `ui-ws-brief-<role>` (a textarea), `ui-ws-brief-save-<role>`,
  `ui-ws-brief-reset-<role>`, `ui-ws-run-<role>`, `ui-ws-stop-<role>` (while it runs), `ui-ws-output-<role>`
  (the outputs that exist and the running state) and `ui-ws-cost-<role>` (usd, turns, duration of the last
  run, or "no run yet"). While a run goes all Run buttons are disabled and the page polls it every second.
  Background refreshes never re-render the panel, so a brief being typed is never overwritten (the 6D
  lesson); a save, an init/refresh/reset or the end of a run re-renders it explicitly.
- **`docs/mock-project-guide.md`** - "Working in the workspace": where it lives, init, refresh (what it
  replaces and what it keeps), running one role from the tab, editing a brief, what a role run costs (plan
  limits and the honest note), reset, and every command-line equivalent.
- **`docs/mock-project-decisions.md`** - "Phase 7A": the location rule, the marker, what refresh keeps,
  one run at a time, the run records, the TEAM_CONFIG-only settings reads.
  **`control/README.md`**: the new routes. **`README.md`**: one line.
- **Tests** (file names contain `workspace`): `scripts/test/workspace.test.ts` (4: the location rules and
  refusals, init/layout/marker/status shape, refresh keeps every output byte for byte and resets briefs,
  the briefs and reset rules), `scripts/test/workspace-run.test.ts` (4: the refusals, a subscription run
  with the fake claude and its record/log/cost, an api run with `--yes`/the key and a failed role, the lock
  and the TEAM_CONFIG model copies), `control/test/workspace-api.test.ts` (4: the header rule and
  init/refresh/reset, the briefs, a role run through the API with its record/log/costRow/runs list and the
  409 rules, stop/404s), `control/test/workspace-browser.test.ts` (the Playwright test: open the tab, create
  the workspace, edit a brief, run a role against the fake claude, see its cost). 13 tests, no model, a fake
  claude in front of the real one in every file that can start a run; every test sets `QA_WORKSPACE` to a
  private temp folder outside the repository.

## Verified

- `node --test` on the four workspace test files: 13/13.
- `npm test`: 239/239 (was 226; +13).
- `./scripts/privacy-check.sh`: OK (492 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks during the build: init/status/refresh/brief-set/brief-reset/reset by CLI; a fake-claude
  subscription run producing the record with usd 0.05/turns 3/duration 1500 and its log; the model written
  into both workspace copies from TEAM_CONFIG before the call; the lock refusing api with
  `api is locked`; the HTTP routes answering 201/409/400/403/200/202/409 per the phase; stop ending the
  group and recording `stopped`.

## Gate

- `./gates/run.sh 7a` -> GATE PASSED: phase 7a (9/9: init/location/refusals/layout/no answer key; refresh
  keeps every output byte for byte; the status shape and the role outputs; run-role refusals, the team
  model, the login, the records and failures; the briefs; reset; the HTTP routes incl. the lock, one run at
  a time and stop; the Workspace tab; docs and own tests).
  Three runs to green, all three items caught by the gate: (1) the guide had to spell the commands out
  (`node scripts/workspace.ts refresh ...` literally, not just the option list); (2) `costRow` in the run
  view must be the raw `cost.tsv` row (the gate matched the role inside it), not a `{usd,turns}` object -
  the record now keeps the raw row; (3) stopping a run whose record already says done must be 400 even if
  the server's own exit event has not arrived yet (my stop path treated the still-present in-memory child
  as running).
- Earlier gates, one at a time: 7-0, 6d, 6c, 6b, 6a, 5b, 5a, 4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a,
  1c, 1b, 1a, 0 -> all GATE PASSED.
- `npm test` -> 239/239; `./scripts/privacy-check.sh` -> OK (493 files scanned); `./scripts/hygiene.sh` ->
  HYGIENE: clean.

## Not verified

- No real `claude -p` was run: only the fake claude stub was used in every test that can start a run, and
  only `claude --help`/`claude --version`/`claude auth status` (model-free) were used while designing.
- The real role runs on the owner's login are the owner's to do (the workspace, the records and the UI
  paths are built for them but were exercised only with the stub).
- No port was busy during this phase; nothing of the owner's was touched.

## Questions

- none.

## Decisions

- `docs/mock-project-decisions.md` "Phase 7A": the workspace outside the repository and the marker rule,
  what refresh keeps (and the kept runs.jsonl when the fresh arena has none), one run at a time across the
  workspace and bench routes, the run records with the raw cost row, and the settings only applying
  through TEAM_CONFIG (the command line never reads the default state file on its own).
