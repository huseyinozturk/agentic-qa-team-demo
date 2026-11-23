# Phase 7C-2: the steps that touch the running app (automation engineer: web, runner: live)

**Goal:** 7C-1 gave the workspace the app's facts and the runner. Now two roles do their real work against the **running app**, one step each, started from the control UI like the lead's strategy step:
1. **Automation engineer, step `web`:** writes a Playwright spec per ready case, checks it with `lint`, runs it live against the app and records for each case whether it is `verified`, `failed` or `blocked`.
2. **Runner, step `live`:** runs the web suite live, so `results/runs.jsonl` holds **real records**, and reports counts, failure classes and host numbers from them.
The owner starts the app (the Stack button, or `node control/cli.ts stack start`); the steps refuse to start while it is down.

**Read first:** `docs/mock-project-phases/lessons.md`, `docs/mock-project-phases/phase-7c1.md`, `docs/mock-project-phases/phase-7b2.md`, `docs/mock-project-phases/phase-7-plan.md` (section 7C), `scripts/workspace.ts` (all of it: steps, briefs, run-role, refresh), `scripts/app-facts.ts`, `control/ui/server.ts` (the `/api/workspace` routes), `control/ui/app.js` (the Workspace tab and the strategy panel), `scripts/bench/briefs/automation-engineer-web.md`, `scripts/bench/briefs/runner-live.md`, `runner/src/webrun.ts`, `docs/mock-project-guide.md`, `control/README.md`.
**Done when:** `./gates/run.sh 7c2` prints `GATE PASSED: phase 7c2`, gates 7c1, 7b2, 7b1, 7a, 7-0 and 6d down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies. **No real app, stack, browser or model is started anywhere** (not in your tests either): the fake `claude` stands in and "the app" is TCP listeners your tests open on free ports. Never run a real `claude -p`. Do not touch `gates/` or `.claude/`. The bench arena (`scripts/arena.ts build`) and the five role briefs stay as they are.

## Decisions already made (do not reopen)
- **The two step briefs are given.** `scripts/bench/briefs/automation-engineer-web.md` and `scripts/bench/briefs/runner-live.md` already exist (written by the owner): **do not change their text**. They use `<date>` like the other briefs.
- **Steps, generalised.** Phase 7B-2 built one step (`qa-lead` / `strategy`, brief name `qa-lead-strategy`). Now there are three, in this table (a step is not a role; `ROLES`, the role cards and the five role briefs do not change):

  | brief name | role | `--step` | needs the app |
  |---|---|---|---|
  | `qa-lead-strategy` | `qa-lead` | `strategy` | no |
  | `automation-engineer-web` | `automation-engineer` | `web` | yes |
  | `runner-live` | `runner` | `live` | yes |

  `init` and `refresh` install all three step briefs as `docs/qa-team/lead/tasks/<date>-bench-<brief name>.md` (the template with `<date>` replaced by the date of the other briefs). Refresh resets an edited step brief and says so with the words `step briefs`. `brief-set`, `brief-reset` and `PUT`/`DELETE /api/workspace/brief/<name>` accept the three names (404 / exit 2 for any other). `run-role <role> --step <step>`: any pair outside the table is exit 2 (HTTP 400) with no call and no record; the run prompt is the usual sentence with the step brief's path; the record gets `"step"`; a run with a `step` is never the role's `lastRun`. `statusView` gets `steps`: an array, in the table's order, of `{ name, role, step, needsApp, brief: {file, text, edited}|null, lastRun }` (`lastRun`: the newest record of that role and step). The existing `strategy` field of 7B-2 stays.
- **Is the app up?** `appStatus()` (exported): checks, with a TCP connect (1.5 s timeout each), the five addresses of `app-facts` urls **computed from the environment at call time** (`WEB_PORT`, `BE_PORT`, `PAYMENT_PORT`, `SELLERS_PORT`, `SHIPPING_PORT`, as `urls()` does) and returns `{ up, services: [{ name, url, up, needed }] }` in the order web, api, payment, sellers, shipping; `needed` is true for `web` and `api` only, and `up` is true when both needed services answer. The other services are reported, never required. `appDownMessage(status)`: `the app is not running (<name> <url>, ...): start the stack (node control/cli.ts stack start, or the Stack button in the control UI) and try again`. CLI: `node scripts/workspace.ts app [--json]` (`app: up`, or the message; always exit 0). HTTP: `GET /api/workspace/app` → the status.
- **The guard.** A step that needs the app is refused while it is down: exit 2 / HTTP 400 with `appDownMessage`, **before** any record, process or call. The plain runs of the engineer and the runner (no step) never need the app (phase 7A behaviour), and the strategy step never does. The dependency link of 7C-1 (`node_modules`) is made for the two roles in their steps too.
- **Outputs.** The engineer's outputs (`roleOutputs`, status) also list `e2e/web/*.spec.ts` and the files of `docs/qa-team/automation/` (not the copied helpers `playwright.config.ts`, `support.ts`, `README.md`).
- **Settings.** The engineer's settings get `Edit(docs/qa-team/automation/**)` and `Write(docs/qa-team/automation/**)` (twins) and nothing else new; the runner's settings are unchanged (it may write `docs/qa-team/runs/**` only; its live records are written by the runner program itself).
- **Real records survive a refresh.** `refresh` keeps `results/runs.jsonl` byte for byte when it contains a line with `"mode": "live"` (the output says `kept results/runs.jsonl (it holds live records)`); otherwise the 7A rule stays as it is.
- **Panel** (in the Workspace tab, after the strategy panel), test ids written **literally in the page code** (not only built from a template): `ui-ws-app` (the panel), `ui-ws-app-state` (up/down, the message when down, one line per service), `ui-ws-step-web`, `ui-ws-step-live` (a card per step), `ui-ws-run-web`, `ui-ws-run-live`, `ui-ws-stop-web`, `ui-ws-stop-live`, `ui-ws-brief-automation-engineer-web`, `ui-ws-brief-runner-live`, `ui-ws-brief-save-automation-engineer-web`, `ui-ws-brief-save-runner-live`, `ui-ws-brief-reset-automation-engineer-web`, `ui-ws-brief-reset-runner-live`, `ui-ws-cost-web`, `ui-ws-cost-live`. The run buttons are disabled while a run goes **or the app is down**; Stop works like the role cards' Stop. The page reads `/api/workspace/app` when the Workspace tab renders.

## Task 1: `scripts/workspace.ts`
The steps table and everything decided under "Steps", "Is the app up?", "The guard", "Outputs" and "Real records". Keep every 7A, 7B and 7C-1 behaviour; the strategy step and its gate (the analyst waits) work exactly as before. A refused step leaves no `.runs` record.

## Task 2: the server and the page
The routes and the panel as decided; the run route accepts the three steps (400 for a wrong pair, 400 `the app is not running ...` while the app is down, 409 while a run goes as always).

## Task 3: settings
The engineer's two new rules. The 7.0 gate (twins, no wider write paths) must still pass.

## Task 4: docs and tests
- `docs/mock-project-guide.md`: extend the workspace section with the flow: start the app, run the engineer's web step, run the runner's live step, where the results are (`e2e/web/`, `docs/qa-team/automation/`, `results/runs.jsonl`, `docs/qa-team/runs/`); name `--step web`, `--step live`, `node scripts/workspace.ts app`, the message `the app is not running`, `docs/qa-team/automation` and that live records survive a refresh. `control/README.md`: `GET /api/workspace/app`. `docs/mock-project-decisions.md`: "Phase 7C-2". Report: `docs/mock-project-reports/phase-7c2.md`.
- Own tests with `workspace` and `steps` (or `app`, `live`) in the file name, **at least 8**, one driving the steps panel with Playwright against a server started with a fake `claude` and your listeners (app down: buttons disabled and the message shown; app up: a step runs and the card shows its cost). Temporary folders only; leave nothing behind (close every listener).

## Do not
- Start the real app, a stack, a browser for a real spec, or a model; run `npx playwright test` on anything.
- Change the two given briefs, the five role briefs, the bench arena, the roster or the hooks.
- Gate any role by the app except in the two steps.
