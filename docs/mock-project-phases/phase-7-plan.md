# Phase 7 plan: from a scripted bench to a team that works on a real app

Status: design for the owner to approve. No prompt or gate is written yet; each sub-phase gets its own
prompt and owner-only gate once its scope is agreed.

## What the first real run taught us (baseline-clean, five roles, Claude login, 2026-11-23)

The run completed (`Demo complete.`, score 100, `COST total_usd=1.54 basis=api-equivalent`), but score 100
is hollow: baseline-clean has no bug, so 11 of 12 checks were "not applicable". The value was in what broke:

| # | Finding | Evidence |
|---|---|---|
| F1 | **Path-scoped `Write(...)` allow rules are ignored.** File writes are governed by `Edit(...)` rules (an `Edit(path)` rule allows the Write tool on that path and still denies other paths). Watcher, runner and the lead (`e2e/test-plan.json`) have `Write(path)` without an `Edit(path)` twin, so they cannot write their own output. | probe in the arena: `Write(docs/qa-team/runs/**)` denied, `Write(./...)`, `Write(/...)`, `Write(**/...)`, absolute `//` all denied; bare `Write` allowed; `Edit(docs/qa-team/runs/**)` allowed and `docs/cases/outside.md` still denied |
| F2 | The automation engineer is told to write `docs/qa-team/testid-requests.md` but its settings do not allow that path. | its report |
| F3 | The runner got an empty `results/runs.jsonl` (0 bytes): the recorded run generator writes failing cases only, so a clean scenario has no records at all and the runner cannot report counts. | `scripts/bench/runs.ts`, runner report |
| F4 | The agents do not run anything: no app is started for them, no suite is executed, `runner/` and the tests are not in the arena. The "run" is a file. | arena contents |
| F5 | The lead could not run `scripts/lead-check.ts` (Bash denied; the script is not in the arena). | lead report |
| F6 | Environment: the Homebrew `claude` (2.1.173) refuses `claude-opus-5-5` (needs 2.1.280+); the desktop app ships 2.1.330. The subscription call needs `USER`/`LOGNAME` in its clean environment on macOS (fixed in `scripts/run-agent.sh`), and the CLI's own login can be revoked while `claude auth status` still says logged in. | runs 1-3 |
| F7 | Cost is small: $1.54 api-equivalent for five roles (analyst $0.80, lead $0.60, the rest under $0.06 each). Plan limits are not the constraint. | cost.tsv |

## 7.0 Fixes before anything new — DONE (gate `./gates/run.sh 7-0`, 8 tests)

- F1/F2 done: every `Write(path)` in `docs/qa-team/settings/*.json` has its `Edit(path)` twin; the automation
  engineer may write `docs/qa-team/testid-requests.md`. The gate checks the pairing and that no role got a
  wider write path. The real permission engine cannot be tested offline; it was verified by real probe calls.
- F6 done: `scripts/check-claude.sh [--probe]` (read-only) prints the CLI version, the login (in the clean
  environment `run-agent.sh` uses), and whether each model of the team can be used; `--probe` makes one tiny
  call per distinct model and catches a revoked token. Run it before a real run.
- F3 moved to 7C: the recorded generator stays failing-only by design; the empty file disappears when real
  runs write one record per case.
- F5 moved to 7C: the lead needs the runner library and the check scripts in the arena; that is part of
  giving the arena the runner.

## 7A Persistent workspace and single-role runs from the UI

Goal: stop rebuilding a throwaway arena per run. The owner has one **workspace** (default
`~/qa-workspace/<project>`) that survives runs, and can run **one role at a time** from the control UI.

- Workspace = the arena layout, kept; "new run" updates inputs (tracker, chat, watch data) instead of wiping.
- UI: a Roles panel with one button per role ("Run watcher", "Run analyst", ...), the task text shown and
  editable before the run, the role's last output, its cost row, and a stop button. Order is the owner's.
- Same safety as 6D: login only when locked, per-role model from the Team tab, a visible "this will use plan
  limits" line, no key ever.
- Gate: runs against the fake `claude` stub (as 6D), real calls only by the owner.

## 7B Lead intake and strategy

Goal: the lead decides *what kind of testing* each input needs before anyone writes cases.

- The lead reads documents and tickets, groups them, and writes `intake.json` and `strategy.md` with
  `test_types` per group (functional, regression, smoke, API, security, accessibility, performance, ...).
- The answer key gains `test_types` per scenario so the scorer can grade the choice; the 12-check scorecard
  gets a `strategy` check (weight to be agreed).
- UI: the intake/strategy output is shown and the owner can accept or edit it before analyst runs.

## 7C The team touches the app

Goal: replace "the run is a file" (F4) with a real run.

- The arena gets read-only access to the running app: URLs and ports, the stack command, the test-id list,
  and the runner CLI (`runner/` and the flow format), never the app source or the answer key.
- Automation engineer writes flows (YAML) for ready cases and **verifies them against the running app** with
  `runner ... run --flow`; each flow is marked verified/failed with evidence.
- Runner executes the plan for real and reports counts, failure classes and host metrics from real records.
- Web first; mobile (iOS simulator) after the web path is stable; Android only when an emulator exists.
- Cost note: this is where token use grows (logs, screenshots). Budgets per role stay; a live run is always an
  explicit owner click.

## 7D The change loop

Goal: the situation the demo exists for. The owner changes the app (example: rename a button) and the team
reacts without being told what changed.

1. A scenario action changes the app and files a tracker ticket ("rename Add to cart to Add to basket").
2. Watcher picks up the ticket and tells the lead what matters for testing.
3. Analyst updates the affected cases and notes the changed source.
4. Automation engineer updates the affected flows/test ids and re-verifies them.
5. Runner re-runs the affected suite; the lead reviews and drafts tickets for real findings.
6. The scorecard grades whether the right cases and flows were found and changed (and nothing else).

## Order and cost

7.0 -> 7A -> 7B -> 7C -> 7D. Each is one prompt plus one gate, built by GLM, swept once by Claude. Real
model runs happen only when the owner starts them; the baseline run costs about $1.5 api-equivalent
(plan limits only, usage credits stay off).

## Decisions (owner, 2026-11-23)

1. Workspace: approved, `~/qa-workspace/tokenmart` (git-ignored, outside the repo).
2. Permissions: every role gets what its job needs, nothing more. The rule is per role and written in its
   settings file (paths and commands), never a blanket bypass; each phase lists the exact additions and a
   gate checks them. Roles that act on the app (7C) get the runner CLI and the app URLs; none gets the
   answer key, the registry or the app source.
3. Test types in 7B: only **smoke, regression, API**. The lead groups the inputs (tickets, requirement docs,
   chat) and assigns each group one or more of these types, with the reason and the source. The scenario's
   answer key states the expected types per input group and the scorer grades the lead's choice (a
   `strategy` check). The lead proposes; the **owner decides** in the UI (accept or edit) before the analyst
   starts.
4. 7D scenarios (owner's description, built in this order):
   - 7D-1 **Chat-driven change:** a Slack-style message says an existing button was renamed. The watcher
     catches it, the lead receives it as a test-case change, analyst and engineer update the cases and the
     flow, the runner verifies.
   - 7D-2 **Ticket-driven change (normal SDLC):** a Jira-style ticket for the same change goes through the
     normal flow; the automation case is changed at the right step and then tested.
   - Both start from the agentic QA control UI (a "change" panel: pick the change, apply it to the app and
     the tracker/chat, then run the roles one by one with 7A).
5. Claude CLI: updated to 2.1.330 (global); the PATH workaround is no longer needed.
