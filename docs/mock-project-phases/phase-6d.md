# Phase 6D: team settings (a model per role, login only) and manual access to the apps

**Goal:** two things the owner needs before the first real agent run.
1. **Team settings.** The owner chooses the model of every role (for example the QA Lead on Opus, the Watcher on Haiku) and can **lock the team to the Claude login**, so no API key can ever be used and no API money can be spent. A small settings file, a command line for it, and a **Team** tab in the control UI.
2. **Manual access.** The owner can open the test apps himself before any test: where the web site is, how to start the iOS simulator app and the Android emulator app, step by step. An **Apps** tab in the control UI shows the addresses, what is up, the simulators found on the machine and the exact commands, and the guide has the step-by-step text.

**Read first:** `docs/mock-project-phases/lessons.md`, README rules, `scripts/run-agent.sh`, `scripts/demo-bench.sh`, `scripts/arena.ts`, `scripts/cost-report.ts`, `scripts/check-agents.ts`, `docs/qa-team/roster.json`, `.claude/agents/*.md`, `control/stack.ts`, `control/ui/server.ts`, `control/ui/app.js`, `control/ui/index.html`, `mobile/README.md`, `web/README.md`, `docs/mock-project-guide.md`, phases 6B and 6C. Phases 0 to 6C must be done. Run `claude --help` (it calls no model) before you design the `--model` flag.
**Done when:** `./gates/run.sh 6d` prints `GATE PASSED: phase 6d`, gates 6c down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies. Nothing here calls a model in the gate or in your tests: a **fake `claude`** stands in. Never run a real `claude -p` while testing (only `claude --help` and `claude auth status` are allowed).

## Decisions already made (do not reopen)
- **The settings file** is `<MOCK_STATE_DIR>/team.json` (default `.mock-state/team.json`, git-ignored with the rest of the state), or the file named by the environment variable `TEAM_CONFIG`. Format: `{ "auth": "api" | "subscription", "lockApi": <bool>, "models": { "<role>": "<model>" } }`, every key optional. Roles are the five of `docs/qa-team/roster.json`. A model is `opus`, `sonnet`, `haiku`, or a full id `claude-...` (the pattern `^(opus|sonnet|haiku|claude-[a-z0-9][a-z0-9.-]*(\[[0-9a-z]+\])?)$`); the selectable list the UI shows is `opus, sonnet, haiku, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5`. Anything else is refused everywhere (command line exit 2, API 400).
- **The roster stays the default.** `docs/qa-team/roster.json` and `.claude/agents/*.md` are never edited by the settings (`scripts/check-agents.ts` keeps passing unchanged). The settings only override, for one run, in the arena.
- **The lock.** `lockApi: true` means: this team runs on the Claude login only. Invariant: a stored state never has `lockApi: true` together with `auth: "api"` (switching the lock on stores `auth: "subscription"`; asking for `api` while locked is refused with a message that says `locked`; a hand-edited file that breaks the invariant is refused when read, not silently fixed). The effective auth is `subscription` when locked, else `auth`, else `api`.
- **Who reads the file.** The command line scripts do **not** read the default file on their own (so existing gates and tests are unaffected on a machine that has settings): `scripts/demo-bench.sh` and `scripts/arena.ts` read it **only when `TEAM_CONFIG` is set in the environment** (non-empty). The control UI always reads and writes it (`TEAM_CONFIG` or the default file) and gives the path to every run it starts as `TEAM_CONFIG`. `scripts/run-agent.sh` never reads the file: it gets the model from the roster of the folder it runs in (the arena has the effective one) and the lock from `QA_API_LOCK=1`.
- **The model reaches `claude` explicitly:** every call of `scripts/run-agent.sh` (both auth modes) gets `--model <the role's model from the roster in its folder>`. The arena build writes the effective model into the arena's `docs/qa-team/roster.json` **and** into the `model:` line of the arena's `.claude/agents/<role>.md`, so the two always agree. `cost.tsv` already records the roster model per row: it now records what was really passed. If `claude --help` says `--model` does not exist or does not override the agent file's model, tell me in the report and keep both copies in step anyway.
- **The auth default with settings.** In `demo-bench.sh` agents mode, when `TEAM_CONFIG` is set: an explicit `--auth` or `QA_AUTH` wins, else the settings' effective auth, else `api`. If the team is locked and the chosen mode is `api` (flag, env or default): exit 2 with a message containing `api is locked`, **before** the money gate, the claude check and any call. A locked run exports `QA_API_LOCK=1`; `run-agent.sh` with `QA_API_LOCK=1` and mode `api` exits 2 with `api is locked` before it looks for `claude` or a key. Without `TEAM_CONFIG`, `demo-bench.sh` behaves exactly as in 6C.
- **Honest about money.** The lock removes the API key path completely; it cannot see whether the owner's Claude account allows paid extra usage beyond the plan limits (a login run can be billed that way if the account allows it). The guide and the Team tab say so and tell the owner to check that setting in his Claude account.
- **No secrets, no account data** anywhere new (the email and organisation of `claude auth status` are still never copied). `/api/auth` keeps exactly its four keys (`mode`, `apiKeyPresent`, `loggedIn`, `authMethod`); its `mode` default now follows the settings when `QA_AUTH` is not set.
- **`cost-report`** gets a top-level `models` in the JSON: `{ "<role>": ["<model>", ...] }` (sorted, unique, from the `model` column); the per-role and total fields do not change. The table shows the models of each role.
- **The Apps panel is read-only.** It starts and stops nothing (the Stack button of 6A already does that), it only looks.

## Task 1: `scripts/team-config.ts`
`node scripts/team-config.ts <command>` (file as above):
- `show [--json]`: table, or `{ exists, auth, lockApi, effectiveAuth, roles: { "<role>": { model, default, budgetUsd } }, models: [<selectable list>] }`. `auth` is the stored one (default `api`), `model` the effective one, `default` the roster's. Never writes.
- `set-model <role> <model>`, `set-auth <api|subscription>`, `lock-api <on|off>`, `reset` (removes the file), `effective-auth` (prints `api` or `subscription`), `locked` (prints `true` or `false`).
- Bad role, bad model, bad value, unknown command, locked + `set-auth api`, a broken or invariant-breaking file: exit 2 with a clear message, and the file is not changed. A missing file means the defaults.
- Export what the UI and the arena need (read, validate, apply a patch, write, remove, view).

## Task 2: the arena, `run-agent.sh`, the bench, `cost-report`
As in the decisions: the arena carries the effective models when `TEAM_CONFIG` is set (and is byte-identical to today when it is not); `run-agent.sh` passes `--model` and honours `QA_API_LOCK`; `demo-bench.sh` follows the settings (login by default, the lock, `QA_API_LOCK`); `cost-report` lists the models. The first line `MODE bench ...`, the `AUTH` and `COST` lines and `Demo complete.` stay as they are.

## Task 3: the Team API and tab
- `GET /api/team` → the same object as `show --json`. The settings file's path is never served.
- `PUT /api/team` `{ "auth"?, "lockApi"?, "models"? }` (the models are merged per role) → writes the file **only if everything validates**, answers like GET. 400 `{ error, problems }` and no change for: an unknown role, a bad model (including a non-string), a bad `auth`, a non-boolean `lockApi`, an unknown key, `lockApi: true` together with `auth: "api"`, `auth: "api"` while locked. Switching the lock on also stores `auth: "subscription"`. Non-GET needs the `X-Control-UI` header as always.
- `DELETE /api/team` → removes the file, answers like GET (defaults), idempotent.
- `POST /api/run`: the auth mode is, in this order: the request's `auth`, then `QA_AUTH` of the server, then the settings' effective auth, then `api`; the run gets `TEAM_CONFIG` for the bench. A real-agents request that resolves to `api` while locked is a 400 containing `locked`, no run is created, nothing is called. A recorded-team run is not affected by the lock.
- **Page** (same rules as before: test ids on everything, no network resources, light and dark): a **Team** tab `ui-tab-team` with the panel `ui-team`: one model select per role `ui-team-model-<role>` (options from `models`, the roster default marked), `ui-team-auth` (API key / Claude login), `ui-team-lock-api` (checkbox "Claude login only, never the API"; while ticked the API option of `ui-team-auth` and of the Run panel's `ui-run-auth` is disabled), `ui-team-save`, `ui-team-reset`, `ui-team-status` (what is saved, errors of a refused save, the sentence about paid extra usage on the account). The Run panel's cost text and its auth select follow the settings. The cost table (`ui-run-cost-table`) shows the models per role.

## Task 4: the Apps API and tab
- `GET /api/apps` → `{ services: [ { name, url, up } ], stack: { running }, signIn: { code, note }, stackCommand, ios: { simulators: [ { name, udid, state } ], commands: [..] }, android: { adb, emulator, sdk, commands: [..] } }`:
  - `services`: exactly `web`, `backend`, `payment`, `sellers`, `shipping`; `url` is `http://127.0.0.1:<port>` with the ports from `WEB_PORT`, `BE_PORT`, `PAYMENT_PORT`, `SELLERS_PORT`, `SHIPPING_PORT` (defaults 5173, 4010, 4021, 4022, 4023, as in `control/stack.ts`); `up` is a real probe (`/` for web, `/health` for the others, 800 ms timeout).
  - `signIn.code` is `123456`; `stackCommand` is `node control/cli.ts stack start`.
  - `ios.simulators`: from `xcrun simctl list devices available -j` (name, udid, state; `[]` if the call fails); `ios.commands`: the stack command and `cd mobile && npx expo run:ios`.
  - `android`: `adb` (an executable `adb` on the PATH), `sdk` (the folder of `ANDROID_HOME`, else `ANDROID_SDK_ROOT`, else `~/Library/Android/sdk` exists), `emulator` (an executable `emulator` on the PATH or in `<sdk>/emulator/`); `commands`: the stack command, `cd mobile && npx expo prebuild --platform android`, `cd mobile && npx expo run:android`. The commands are shown even when the tools are missing.
- **Page:** an **Apps** tab `ui-tab-apps` with the panel `ui-apps`: `ui-apps-services` (each service with its address and an up/down mark), `ui-apps-web` (a link that opens the web site in a new tab, disabled-looking and explained while the web is down), `ui-apps-ios` (the simulators and the commands, each command with a copy button), `ui-apps-android` (what is found and what is missing, in words, and the commands), `ui-apps-status` (the sign-in hint: any e-mail address and the code 123456; what to do first: start the stack). A refresh button. The panel never starts anything.

## Task 5: the guide
In `docs/mock-project-guide.md`, two new sections (check every command against the repo; say plainly what you could not verify on this machine):
- **Choosing the models and the billing**: the settings file (`team.json`, `TEAM_CONFIG`), the Team tab, the command line, what the lock does and does not do (including the paid-extra-usage warning and where to check it in the Claude account), how to read the models in the cost report, how to compare two models for one role (change it, run, compare `cost.json`), what the arena copies and that `roster.json` is never edited, `--model`.
- **Opening the apps yourself**: step by step. Start the stack (the Stack button or `node control/cli.ts stack start`), the web site at `http://127.0.0.1:5173` and how to sign in (any e-mail, code `123456`), what the other four services are for and their ports; the iOS simulator (list the simulators, boot one, `cd mobile && npx expo run:ios`, what the first build does and how long it may take, the app reaching the stack at localhost); the Android emulator (what must be installed first: Android Studio, an SDK, an emulator image; `ANDROID_HOME`; creating a virtual device; `npx expo prebuild --platform android`; `npx expo run:android`; `adb devices`; the emulator reaches the host as `10.0.2.2`), and a "something does not work" list (port busy, stack down, simulator not booted, `adb` not found). The Android part must say that it was **not** verified on the development machine.
- Also one paragraph in `mobile/README.md` pointing to it.

## Task 6: tests and docs
- At least **8** own tests (no model: a fake `claude` and, for the apps, fake `xcrun`/`adb` on the PATH), in files with `team` or `apps` in the name under `control/test/` or `scripts/test/`: the settings file rules and the invariant, the arena models, `--model` in both modes, the lock in `run-agent.sh` and in the bench, the bench defaults with `TEAM_CONFIG`, the Team API (valid and refused), the run defaults and the lock refusal through the API, the Apps API (addresses, up/down, simulators, Android with and without tools), `cost-report` models, plus **one Playwright browser test** (like the earlier `ui-*-browser` tests): change a model and the lock on the Team tab, save, see the API answer, and open the Apps tab and see the web link with the right port.
- `README.md` (one line), `control/README.md` (`/api/team`, `/api/apps`, the new `/api/run` default), `docs/mock-project-decisions.md` heading `Phase 6D` (settings file and who reads it, the lock and its invariant, `--model` and the two copies of the model in the arena, the honest money note, the read-only Apps panel).

## Task 7: run everything
```bash
./gates/run.sh 6d
./gates/run.sh 6c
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
ONE AT A TIME; never two sweeps at once (shared ports). Stop any UI server or stack you started yourself before running the gates. Do not touch a stack or UI the owner started (if a port is busy, say so in the report instead of killing it). Never run a real `claude` call.
