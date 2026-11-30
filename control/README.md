# control/

The control-plane CLI: `control scenario list|path <name>|apply|reset|status`,
`control clock set|advance|now`, `control tracker effective`,
`control registry validate`, `control sources check|effective`,
`control stack start|status|stop` and the `ui` below. It reads and writes the
runtime state (`.mock-state/`, git-ignored), so the owner can flip any
condition with one command and no rebuild. `scenario path <name>` prints the
folder a scenario lives in (repository first, then the owner's custom folder),
which is how every tool - and the shell scripts - find a scenario's files,
answer keys included. Filled in phase 1A. Described in
docs/mock-project-brief.md sections 3, 5.1, 5.4 and 10.

## The control UI (phase 6A)

```bash
node control/cli.ts ui [--port <n>]    # default 4030; --port 0 picks a free port
```

Serves a local page (`control/ui/index.html`, `app.js`, `style.css`) on
127.0.0.1 only. Its first stdout line is `UI http://127.0.0.1:<port>`; it
stays in the foreground until SIGINT/SIGTERM. A busy port is exit 3. The
owner's own scenarios are saved in `scenarios-local/` (git-ignored, override
`SCENARIOS_LOCAL_DIR`) with no answer key, so they are not scored yet.
Everything the page does goes through the same code as the CLI.

API (JSON; errors are `{ "error", "problems" }` with a 4xx status; every
request that changes something must carry the header `X-Control-UI: 1` and a
local `Host`, else 403 and nothing changes):

| Route | What it does |
|---|---|
| `GET /api/state` | the applied scenario, the clock, the stack state |
| `GET /api/scenarios` | every scenario (repository and custom) with its knobs |
| `GET /api/scenarios/<name>` | the same plus the overlay contents for the editor |
| `POST /api/scenario/apply` | applies a scenario exactly as `control scenario apply` |
| `POST /api/scenario/reset` | as `control scenario reset` |
| `POST /api/clock` | `{ "set": "<iso>" }` or `{ "advance": "<n><m|h|d>" }` |
| `GET /api/registry` | every registry entry, the allowed integration modes, the agents' worst-case cost |
| `GET /api/tracker` | the effective tickets at the clock (unredacted, the owner's view) |
| `GET /api/chat` | the effective chat channels, flattened, up to the clock |
| `GET /api/sources` | the effective documents and designs of the applied scenario |
| `POST /api/custom` | saves a custom scenario (validated whole; nothing written on error) |
| `DELETE /api/custom/<name>` | removes a custom scenario (repository or applied: refused) |
| `GET /api/custom/<name>/expected` | `{ "exists", "expected" }` - the custom scenario's key |
| `PUT /api/custom/<name>/expected` | saves the key after the real `expectedCheck` passes (staged, nothing invalid on disk) |
| `DELETE /api/custom/<name>/expected` | removes the key (404 if none) |
| `POST /api/custom/<name>/expected/draft` | drafts a key from the scenario (bugs, injections, secrets); `observe: true` adds a live observation |
| `POST /api/run` | `{ "scenario", "team", "runs", "yes", "auth"? }` - starts the bench story (202; 409 while one runs; agents need `yes`). The auth default: the request, then `QA_AUTH`, then the team settings, then api; a locked team refuses api |
| `GET /api/run/<id>` | the run, its redacted log tail, its scorecard and its per-role `cost` report |
| `POST /api/run/<id>/stop` | stops a running run (SIGTERM to its process group) |
| `GET /api/runs` | the run history, newest first |
| `GET /api/auth` | `{ "mode", "apiKeyPresent", "loggedIn", "authMethod" }` - what a run would use; never a key, never an e-mail |
| `GET /api/team` | the team settings view (models per role, auth, the lock, the selectable list); never the file's path |
| `PUT /api/team` | `{ "auth"?, "lockApi"?, "models"? }` - validated whole, written only when everything passes (400 with problems otherwise) |
| `DELETE /api/team` | removes the settings file (idempotent), answers like GET |
| `GET /api/apps` | the read-only apps view: services with addresses and up/down, the simulators, the Android findings, the commands |
| `GET /api/workspace` | the workspace status view plus `locked`, `effectiveAuth`, `strategy` and `steps`; never errors for a missing workspace |
| `GET /api/workspace/strategy` | the strategy view: the brief, the proposal, the owner's decision, the state and the strategy run (200 also with no workspace) |
| `PUT /api/workspace/strategy` | `{ "accept": true }` or `{ "groups": [...] }` records the owner's decision and returns the new view (400 with `problems` for no proposal or a bad proposal/edit) |
| `POST /api/workspace/init` | `{ "scenario" }` creates the workspace (201; 409 when it already exists; 400 for an unknown scenario or a refusal) |
| `POST /api/workspace/refresh` | `{ "scenario"? }` brings new inputs in, keeping the role outputs (409 while a role run goes) |
| `POST /api/workspace/reset` | `{ "confirm": true }` deletes the workspace (400 without the confirmation) |
| `GET /api/workspace/app` | whether the app is up: the five services (web and api are required), from the stack's ports at request time |
| `POST /api/workspace/score` | collects the workspace into a temporary bundle and scores it against its scenario's key; returns the stored card (400 without a workspace, 409 while a run goes) |
| `GET /api/workspace/scores` | the workspace score history, newest first (`[]` when none) |
| `GET /api/workspace/coverage` | `{ cases, rows }`: every statement of the sources, the cases that cite it and whether they ran (400 when the workspace, a case or a step cannot be read). No model; the score does not change |
| `GET /api/workspace/coverage/pack` | downloads the review file for another model; it and its snapshot are written to the `.coverage` folder next to the workspace (400 without cases) |
| `GET /api/workspace/report` | builds the round report from the workspace as it is now and answers `{ markdown, report, path, jsonPath }`; the files are written next to the scorecards, never inside the workspace or the repository (400 without a workspace or with a scores folder in either) |
| `GET /api/workspace/file?path=<relative>` | the text of one file inside the workspace (absolute paths, `..`, symlinks that leave the workspace, folders and files over 1 MB are refused) |
| `GET /api/workspace/changes` | `{ changes: [{ name, description, ids }], applied: { name, at } | null }` |
| `POST /api/workspace/change` | `{ "scenario" }` applies a change scenario to the workspace inputs, the marker and the app (400 no workspace / not a change / already applied; 409 while a run goes; 200 with the status) |
| `DELETE /api/workspace/change` | reverts the applied change (400 nothing applied; 409 while a run goes; 200 with the status) |
| `PUT /api/workspace/brief/<role>` | `{ "text" }` edits a role or step brief (1 to 20000 characters) |
| `DELETE /api/workspace/brief/<role>` | restores the brief's original (400 when it was not edited) |
| `POST /api/workspace/run` | `{ "role", "step"?, "auth"?, "yes"? }` starts one role or step (202; 400/409 for the refusals). The steps are `qa-lead`/`strategy`, `automation-engineer`/`web` and `runner`/`live`; `web` and `live` are refused while the app is down, and the analyst is refused until the owner decides the strategy. |
| `GET /api/workspace/run/<id>` | the run record with its redacted log tail and its cost row |
| `POST /api/workspace/run/<id>/stop` | stops a running role (its whole process group; the record says stopped) |
| `GET /api/workspace/runs` | the workspace run history, newest first |
| `GET /api/show` | the Watch page: the recordings (newest first), the demo run's state and the number of web specs per source |
| `GET /api/show/<id>/events?from=<n>` | a recording's events from position n, the next position and `running`, `done` or `interrupted` |
| `GET /api/show/<id>/frame/<name>.jpg` | one picture of the screen |
| `POST /api/show/run` | `{ "source": "workspace" \| "repository", "slow"? }` runs the web regression suite on a temporary copy and records it (202; 409 while another run goes, the run lock is held or the app is down). No model; the workspace's results and score do not change |
| `POST /api/show/stop` | ends the demo run after the current test, so its clean-up still happens |
| `GET /api/stack` | `{ "running", "services": [{ "name", "up" }] }` |
| `POST /api/stack` | `{ "action": "start" \| "stop" }`, run as the CLI runs it |

### The round report

`node scripts/workspace.ts report [--json]` builds the round report from the
workspace as it is now: the newest scorecard (or "not scored yet"), the totals
of the newest run of every role, and one section per role in pipeline order
with the run's model/auth/status/cost/denials, its output files, its work
summary (cases, specs, the newest runner batch and its classes, the lead's
drafts) and the lead's verdict for its handoff. Missing or unparsable files are
reported as missing, never crash. The `.md` and `.json` files are written as
`report-<timestamp>.md|json` next to the scorecards (outside the workspace and
the repository) and the command prints `report: <path>` last.

The Workspace tab's score panel has a **Round report** button that fetches the
same report and shows it in the page's viewer; each output file name in a role
card opens that file's text in the same viewer.

Answer keys live beside their custom scenario (`scenarios-local/<name>/expected.yaml`);
runs under `results/ui-runs/` (override `UI_RUNS_DIR`). `./scripts/demo-agents.sh
--scenario <name>` is the command line for the real-agents bench story (on the
Claude login instead of an API key: `--auth subscription` or `QA_AUTH=subscription`;
opt-in, never automatic). `GET /api/auth` reports what a run would use (never the
key, never the account's e-mail), `POST /api/run` accepts `"auth"`, the run view
carries `cost` (the per-role report), and `node scripts/cost-report.ts` prints the
per-role usage and cost table with its basis (billed or API-equivalent).
