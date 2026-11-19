# Phase 6A: the control UI (a local web page for the test bench)

**Goal:** `node control/cli.ts ui` starts a small local web page. The owner uses it to look at the bench, change it (scenario, clock, seeded bugs, failure modes) and **author their own scenarios**: extra tickets, extra chat messages, edited documents and designs, so that the agents have something to catch. Everything the page does goes through the same code as the control CLI. No new dependencies, no build step, no framework, no network resources.
**Read first:** `docs/mock-project-phases/lessons.md`, README rules, `control/README.md`, `control/cli.ts`, `control/scenario.ts`, `control/lib.ts`, `control/registry.ts`, `control/tracker.ts`, `control/chat.ts`, `control/sources.ts`, `control/stack.ts`, `scenarios/README.md`, two or three `scenarios/*/scenario.yaml` and their `overlays/`, `scripts/arena.ts`, `docs/mock-project-guide.md`. Phases 0 to 5B must be done.
**Done when:** `./gates/run.sh 6a` prints `GATE PASSED: phase 6a`, gates 5b down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
The look of the page is judged by the owner afterwards; the gate checks the contract below (the server, the API, the test ids, no outside resources).

## Decisions already made (do not reopen)
- **Who it is for.** The owner, on their own machine. It is a control panel, not a product: plain HTML, CSS and JavaScript files served by a Node `http` server. Light and dark follow the system. English texts.
- **Local only.** The server binds `127.0.0.1` only. Every request that changes something (any method other than GET) must carry the header `X-Control-UI: 1` and a `Host` of `127.0.0.1:<port>` or `localhost:<port>`, otherwise it is answered with 403 and nothing changes (this stops a web page in another tab from driving the bench).
- **No new rules.** The page may show everything, including the seeded bugs (it is the owner's page). It never shows or writes any `expected.yaml` content except whether the key exists. Authoring answer keys is phase 6B, not this one.
- **Custom scenarios live outside the repository.** The owner's own scenarios are saved in a git-ignored folder `scenarios-local/` (override: `SCENARIOS_LOCAL_DIR`), one folder per scenario with the same layout as `scenarios/<name>/` (`scenario.yaml` and `overlays/`). They have **no answer key**, so they cannot be scored yet; they can be applied, inspected and used as the world the agents are given. Add `scenarios-local/` to `.gitignore`.
- **One choke point.** Every tool that takes a scenario name must find the custom ones too: `control scenario list|apply`, `control sources effective`, `control tracker effective`, `scripts/arena.ts build`, `scripts/fetch.ts`, `control stack` (integrations), `scripts/demo.sh --scenario`. The simplest way is in `control/scenario.ts` (`listScenarios`, `loadScenario`): look in `scenariosDir()` first, then in the custom folder. A name that exists in both resolves to the repository one, and the UI refuses to save a custom scenario with the name of a repository scenario. The listing marks custom scenarios. With no `scenarios-local/` folder nothing changes for anyone (all existing gates and tests keep passing unmodified).

## Task 1: the server
`node control/cli.ts ui [--port <n>]` (default 4030; `--port 0` picks a free port). Its **first stdout line** is `UI http://127.0.0.1:<port>` and nothing else is printed before it. Stays in the foreground until killed (SIGINT/SIGTERM close it cleanly). If the port is busy: exit 3 with a message. It honours `MOCK_STATE_DIR`, `SCENARIOS_DIR`, `SCENARIOS_LOCAL_DIR`, `MOCK_TOOLS_DIR`, `BUGS_REGISTRY` like the rest. The code lives in `control/ui/` (`server.ts`, `index.html`, `app.js`, `style.css`). A static file route serves only those three files (no path traversal; `GET /../x` is 404).

JSON API (all bodies and answers JSON; errors are `{ "error": "<message>", "problems": [ ... ] }` with a 4xx status; a bad request never crashes the server):
- `GET /api/state` → `{ "scenario": <name|null>, "clock": <iso|null>, "description": <string|null>, "custom": <bool>, "stack": { "running": <bool> } }`.
- `GET /api/scenarios` → `[ { "name", "description", "clock", "custom": <bool>, "hasKey": <bool>, "modes": [..], "bugs": [..] (backend + every surface, deduplicated, sorted), "integrations": { "payment": <mode|"none">, "sellers": .., "shipping": .. }, "tickets": <number of extra tickets in the overlay>, "chat": <number of extra messages> } ]`, sorted by name. `hasKey` is whether `expected.yaml` exists.
- `GET /api/scenarios/<name>` → everything above plus the overlay contents so the editor can load it: `"overlay": { "tickets": [...], "chat": { "channel", "messages": [...] } | null, "docs": { "<file>.md": "<text>" }, "designs": { "<file>.md": "<text>" } }`. 404 for an unknown name.
- `POST /api/scenario/apply` `{ "name" }` → applies exactly as `control scenario apply` does (including asking a running backend to reload) and answers like `GET /api/state`. Unknown or invalid scenario: 400 with the problems.
- `POST /api/scenario/reset` → as `control scenario reset`.
- `POST /api/clock` `{ "set": "<iso>" }` or `{ "advance": "<n><m|h|d>" }` → as the CLI; answers `GET /api/state`; invalid input is 400.
- `GET /api/registry` → `{ "entries": [ { id, kind, surface, summary, severity } ... every entry of the registry ], "modes": { "payment": [...], "sellers": [...], "shipping": [...] }` (the allowed modes per integration, from `control/scenario.ts`; do not copy the lists, import them).
- `GET /api/tracker` → the effective tickets at the current clock (what `control tracker effective` prints, the applied scenario's overlay merged, the clock applied). `GET /api/chat` → the same for the chat channels (flattened messages up to the clock). Both are the owner's raw views (nothing is redacted here).
- `GET /api/sources` → the effective documents and designs of the applied scenario: `{ "docs": { "prd.md": "<text>", ... }, "designs": { ... } }` (what `sources effective` writes).
- `POST /api/custom` `{ "name", "description", "clock", "bugs": { "backend": [...], "web": [...], "mobile": [...] }, "modes": [...], "integrations": { "payment": "<mode>", "sellers": "<mode>", "shipping": "<mode>" }, "tickets": [ <ticket objects> ], "chat": { "channel", "messages": [ { "at", "author", "text" } ] } | null, "docs": { "<file>.md": "<text>" }, "designs": { "<file>.md": "<text>" } }` → writes `scenarios-local/<name>/scenario.yaml` and the overlay files in the **same formats** the repository scenarios use (the overlays must be accepted by `tracker.ts`, `chat.ts` and `sources.ts` exactly as the existing ones are), validates the whole thing with the same validators `scenario apply` uses (bug and mode ids against the registry, integration modes, clock, the overlay folder rules) and answers the same shape as `GET /api/scenarios/<name>`. A scenario has one chat overlay, so the editor offers one channel (a repository overlay file is one channel). Rules: `name` matches `^[a-z0-9][a-z0-9-]{1,40}$`; it must not be the name of a repository scenario (400); saving over an existing custom one replaces it (the whole folder is rewritten, nothing stale is left); a ticket with a key that already exists in the base tracker is allowed (it overrides it, as repository overlays do) but a ticket without `key`, `summary` or `status` is 400 (the other ticket fields are optional and filled with defaults so the ticket shows up at the scenario clock: `type` task, `priority` medium, `created_at` one hour before the scenario clock, `initial_status` equal to `status`, `updated_at` equal to `created_at`; `status` must be one of the tracker's statuses, else 400); document and design file names must be plain `<name>.md` (no slashes, no `..`). Nothing is written when anything is invalid (no half-written folder).
- `DELETE /api/custom/<name>` → removes the custom scenario's folder; refuses (400) for a repository scenario and for the currently applied scenario; 404 for an unknown name. It must never delete anything outside `scenarios-local/`.
- `POST /api/stack` `{ "action": "start" | "stop" }` → as `control stack start|stop`; `GET /api/stack` → `{ "running": <bool>, "services": [ { "name", "up": <bool> } ] }`. (The stack's own tests are slow; the gate calls only `GET`. The POST must work, and must not hang the server: run it as the CLI does, in a child process.)

## Task 2: the page
One page, no router. Every interactive element has a `data-testid` (the project's own rule). Required test ids (the gate looks for them in `index.html`/`app.js`; dynamic ones are built from the id, e.g. `ui-bug-BE-oversell-race`):
- header: `ui-scenario-current`, `ui-clock-current`, `ui-reset`, `ui-stack-status`.
- scenario list: `ui-scenario-list`, one `ui-scenario-<name>` per scenario with `ui-apply-<name>`; custom ones also `ui-delete-<name>` and `ui-edit-<name>`; a "key / no key" badge `ui-key-<name>`.
- clock: `ui-clock-input`, `ui-clock-set`, `ui-clock-advance-input`, `ui-clock-advance`.
- registry browser: `ui-registry-list` (every bug and mode with its summary).
- scenario editor ("New scenario", also used to edit a custom one, and "Duplicate" a repository one into a custom one): `ui-editor`, `ui-name`, `ui-description`, `ui-clock-field`, one checkbox per bug `ui-bug-<id>` (grouped by surface), one checkbox per backend mode `ui-mode-<id>`, one select per integration `ui-integration-payment`, `ui-integration-sellers`, `ui-integration-shipping`, ticket rows (`ui-ticket-add`, per row `ui-ticket-key`, `ui-ticket-summary`, `ui-ticket-status`, `ui-ticket-description`, `ui-ticket-remove`), chat rows (`ui-chat-add`, `ui-chat-channel`, `ui-chat-at`, `ui-chat-author`, `ui-chat-text`), document and design editors (`ui-doc-select`, `ui-doc-text`), `ui-save`, `ui-save-apply`, `ui-editor-errors` (shows the `problems` of a failed save).
- views: `ui-tab-tracker`, `ui-tab-chat`, `ui-tab-sources`, each showing what the agents will be given at the current clock (read-only), so the owner can check the effect of an edit.
- a short help line next to the editor: "Custom scenarios have no answer key, so they cannot be scored yet."
The page must work with no network: no `http://` or `https://` URL in any served file except `http://127.0.0.1`/`localhost` ones the page builds itself; no CDN, no web font, no analytics. After an action the page refreshes its own state; errors are shown, never swallowed. Make it clear and pleasant: a calm layout, the current scenario and clock always visible, sensible spacing, keyboard friendly. Use the `ui-ux-pro-max` skill if you have it.

## Task 3: tests and docs
- At least **8** own tests in `control/test/` (and `scripts/test/` where it fits): the 403 rule, the static route and traversal, `scenarios` listing with custom marking, saving a custom scenario and loading it back, validation errors leave nothing behind, name clash with a repository scenario, delete rules, the custom scenario found by `scenario apply`, `sources effective`, `tracker effective` and `arena build`, clock set and advance.
- `docs/mock-project-guide.md`: a section "The control UI": how to start it, what each part does, how to build a scenario for the agents to catch things (an example: add a ticket with a hidden instruction, an edited design with a missing test id), where custom scenarios live, that they have no key yet.
- `control/README.md`: the `ui` command and the API list. `README.md`: one line pointing at the guide.
- `docs/mock-project-decisions.md`: heading `Phase 6A` (local only and the header rule, custom folder outside the repository, one choke point, no key authoring yet).

## Task 4: run everything
```bash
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
ONE AT A TIME; never two sweeps at once (shared ports). The gate starts the UI on a free port with private state and scenario folders; stop any UI you started yourself before running it.
