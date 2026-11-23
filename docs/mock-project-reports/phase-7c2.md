# PHASE 7C-2 REPORT

## Built

- **`scripts/workspace.ts`** - three steps instead of one, and the guard for the
  two that need the live app.
  - The table: `qa-lead`/`strategy` (no app), `automation-engineer`/`web` (needs
    the app), `runner`/`live` (needs the app). A step is not a role: `ROLES`, the
    role cards and the five role briefs are untouched, and a run with a `step`
    is never a role's `lastRun`.
  - `init` and `refresh` install the three step briefs
    (`qa-lead-strategy`, `automation-engineer-web`, `runner-live`) as
    `docs/qa-team/lead/tasks/<date>-bench-<name>.md` (the templates with
    `<date>` replaced by the workspace's date); the two new templates are the
    owner's files, byte for byte. An edited step brief is reset by refresh and
    the output says `step briefs` (and still mentions the strategy brief, as
    7B-2 requires). `brief-set`, `brief-reset` and the brief routes accept the
    three names; any other name stays a refusal.
  - `statusView.steps` lists `{ name, role, step, needsApp, brief, lastRun }`
    in the table's order; `lastRun` is the newest record of that role **and**
    step. The 7B-2 `strategy` field and the analyst gate are unchanged.
  - `appStatus()` (exported, synchronous) checks the five stack addresses from
    the environment at call time (`WEB_PORT`, `BE_PORT`, `PAYMENT_PORT`,
    `SELLERS_PORT`, `SHIPPING_PORT`) with one TCP connect per service (1.5 s
    timeout, checked in parallel by one tiny child); `web` and `api` are the
    needed ones, `up` is true when both answer, the rest are only reported.
    `appDownMessage()` is the sentence the owner reads. `node
    scripts/workspace.ts app [--json]` prints `app: up` or the message (always
    exit 0).
  - The guard: a step whose `needsApp` is true is refused with exit 2 and the
    app-down message **before** a brief is read, a record written, a process
    spawned or a call made. A step pair outside the table is exit 2 with no
    record. Plain runs of the engineer and the runner and the strategy step
    never need the app. The 7C-1 `node_modules` link still applies to the two
    roles in their steps.
  - The engineer's outputs now also list `e2e/web/*.spec.ts` and the files of
    `docs/qa-team/automation/` (never the copied `playwright.config.ts`,
    `support.ts` or `README.md`).
  - `refresh` keeps `results/runs.jsonl` byte for byte when it holds a line with
    `"mode": "live"` and says `live records`; otherwise the 7A rule stands.
- **`control/ui/server.ts`** - `GET /api/workspace/app` returns the status;
  `GET /api/workspace` carries `steps`; the brief route accepts the three step
  names; `POST /api/workspace/run` accepts the three step pairs (any other pair
  400, `the app is not running ...` 400 for a step that needs the app before
  anything starts), one run at a time as always.
- **`control/ui/app.js`** - under the strategy panel, the app panel
  (`ui-ws-app`): the state (`ui-ws-app-state`) with the down message and one
  line per service, and one card per app step (`ui-ws-step-web`,
  `ui-ws-step-live`) with its brief, save/reset, run/stop and last-run cost
  (`ui-ws-cost-web`, `ui-ws-cost-live`). The run buttons are disabled while the
  app is down or a run goes; stop works like the role cards'. The test ids are
  written literally in the page code. The page reads `/api/workspace/app` when
  the Workspace tab renders.
- **`docs/qa-team/settings/automation-engineer.json`** - `Edit` and `Write` of
  `docs/qa-team/automation/**` (twins); the runner's settings are unchanged.
- **Docs**: `docs/mock-project-guide.md` "The two steps that touch the running
  app" (start the app, `workspace.ts app`, `--step web`, `--step live`, where
  the specs/notes/records go, the refusal, live records surviving a refresh);
  `control/README.md` the new route and the step pairs; `docs/mock-project-decisions.md`
  "Phase 7C-2".
- **Tests** (9, names with `workspace-steps`): `scripts/test/workspace-steps.test.ts`
  (5: the three step briefs and their reset, the app check down/half/up, the
  guard and the run records with the link, the engineer's outputs, live records
  kept by refresh), `control/test/workspace-steps-api.test.ts` (3: the app state
  and the steps view, the guard and the two step runs through HTTP, the step
  briefs through the API) and
  `control/test/workspace-steps-browser.test.ts` (Playwright: the down message
  and disabled run buttons, then the listeners open, a step runs and its card
  shows the cost). "The app" in every test is TCP listeners on free ports; the
  fake `claude` is first on PATH wherever a run starts; no real app, stack,
  browser for a spec or model is used.

## Verified

- `node --test` on the three new files: 9/9.
- `npm test`: 271/271 (was 262; +9).
- `./scripts/privacy-check.sh`: OK (529 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks: the workspace has the eight briefs (five roles + three steps); the
  app check is down with no listeners, half with only the web listener, up with
  both; the two steps are refused while down (no `.runs` at all) and run with the
  link when up; the plain runs of the engineer and the runner and the strategy
  step do not need the app; a live line in `results/runs.jsonl` survives a
  refresh. One bug was found and fixed in the page: `wsSetBusy` (which only knows
  about a run going) re-enabled the step buttons after the panel had disabled
  them for a down app; the panel now re-applies the app-down disable after it.

## Gate

- `./gates/run.sh 7c2` -> GATE PASSED: phase 7c2 (9/9: the step briefs; the app
  check; the guard, the calls, the records and the link; the engineer's outputs;
  live records kept by refresh; the HTTP side; the panel ids; the briefs'
  content and the settings; the docs and the own tests).
- Older gates, one at a time: 7c1, 7b2, 7b1, 7a, 7-0, 6d, 6c, 6b, 6a, 5b, 5a,
  4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 -> all GATE PASSED
  in one clean sweep.
- `npm test` -> 271/271; `./scripts/privacy-check.sh` -> OK (529 files scanned);
  `./scripts/hygiene.sh` -> HYGIENE: clean.

## Not verified

- No real app, stack, browser for the app specs or model was started; the live
  runner modes themselves are exercised against the fake claude and the
  listeners only (the runner program is 7C-1's recorded mode; the roles' live
  work is what 7C-2 wires up).
- No port was busy during this phase; every listener and temporary folder is
  closed/removed by the tests.

## Questions

- none.

## Decisions

- Steps stay separate from roles: their own briefs and records, no change to
  `ROLES`, the role cards or the five role briefs.
- The app is checked with a TCP connect on the stack's addresses at call time
  (web and api needed; the other services reported), and only the two app steps
  are guarded - before a record, process or call.
- Live runner records are never lost to an input refresh; the engineer's notes
  live under `docs/qa-team/automation/` (the only new place it may write).
