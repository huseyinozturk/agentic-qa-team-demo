# PHASE 7B-2 REPORT

## Built

- **`scripts/workspace.ts`** - the strategy step in the workspace and the owner's decision.
  - `init` and `refresh` install the lead's strategy brief from
    `scripts/bench/briefs/qa-lead-strategy.md` with `<date>` replaced by the date of the workspace's other
    briefs (the scenario clock date, `2026-03-16` for the repository scenarios) as
    `docs/qa-team/lead/tasks/<date>-bench-qa-lead-strategy.md`. It is not one of the five role briefs:
    `ROLES`, the `status` role list and the role cards are unchanged, and `newestBrief('qa-lead')` still
    returns the review brief. `refresh` resets an edited strategy brief (and removes the stale `.orig`) and
    its output says `strategy brief`.
  - `brief-set`/`brief-reset` accept the name `qa-lead-strategy` with the same "keep the original once"
    rule; any other unknown name is still refused (exit 2).
  - `run-role qa-lead --step strategy` (same auth, lock, model and cost rules as every run; the lead's
    model) uses the strategy brief and the usual prompt sentence with its path; the record gets
    `"step": "strategy"` (ordinary records have no `step`). `--step` with any other value or any other role
    is exit 2 and no call. A role card's `lastRun` ignores step runs; the strategy view has its own
    `lastRun`.
  - `strategyView` (exported; in `status --json`, `GET /api/workspace` and
    `GET /api/workspace/strategy`): no workspace -> `{ exists: false }`; otherwise the brief
    (`file`, `text`, `edited`), the proposal (`exists`, `valid`, `problems`, `groups`, `sha` from
    `validate`/7B-1; a non-JSON file is `invalid` with `strategy.json is not valid JSON`), the decision
    (`status`, `decidedAt`, `groups`, `stale` when `proposalSha` is not the current sha) and `state`:
    `none`, `invalid`, `proposed`, `accepted`, `edited` or `stale`.
  - `strategy-decide --accept` takes the proposal's groups as they are (no proposal -> exit 2 with
    `not proposed`; problems -> the `validate` messages, exit 2, nothing written). `strategy-decide --file
    <path>` takes and validates `{ "groups": [...] }` and writes an `edited` decision (also needs a
    proposal; bad edit -> exit 2, nothing written). The decision is
    `docs/qa-team/lead/strategy-decision.json` =
    `{ status, decidedAt, proposalSha (sha256 of the proposal text as decided), groups }`; the proposal
    itself is never changed. `strategy [--json]` prints the view or `strategy: <state>`.
  - **The analyst gate:** once `docs/qa-team/lead/strategy.json` exists, `run-role analyst` is refused with
    exit 2 and `decide the test strategy first` when there is no decision or it is stale; nothing is
    called. No other role is gated, and with no proposal the workspace behaves exactly as in 7A. With a
    fresh decision the analyst's prompt gets one more sentence naming
    `docs/qa-team/lead/strategy-decision.json` and the three types; its brief is not rewritten. `refresh`
    keeps the proposal and the decision byte for byte.
- **`control/ui/server.ts`** - `GET /api/workspace` carries `strategy`; `GET /api/workspace/strategy`
  answers 200 (also with no workspace) and `PUT /api/workspace/strategy` takes `{ "accept": true }` or
  `{ "groups": [...] }`, returns the new view, or 400 `{ error, problems }` (no proposal, problems in the
  proposal/edit); other methods 405, and the existing `x-control-ui` rule applies. `POST
  /api/workspace/run` takes an optional `step`: `"strategy"` only with `role: "qa-lead"` (else 400, no
  process); the analyst gate is checked before a process is spawned (400 with the message); one run at a
  time as before. The brief route accepts `qa-lead-strategy`. A just-started strategy run's synthetic GET
  and a stopped strategy run's record keep their `step`.
- **`control/ui/app.js`** - the strategy panel above the role cards (`ui-ws-strategy`): the state word
  (`ui-ws-strategy-state`) and a sentence per state (including that the analyst cannot start before the
  decision), the problems of an invalid proposal, one row per group
  (`ui-ws-strategy-group-<id>`) with its title, inputs and why and one checkbox per type
  (`ui-ws-strategy-type-<id>-<smoke|regression|api>`), checked as in the proposal or the fresh decision;
  "Accept as proposed" (`ui-ws-strategy-accept`, disabled unless the proposal is valid), "Save my edit"
  (`ui-ws-strategy-save`, sends the checkboxes as they are), run/stop of the step
  (`ui-ws-run-strategy`/`ui-ws-stop-strategy`), and the strategy brief
  (`ui-ws-brief-qa-lead-strategy`, `ui-ws-brief-save-qa-lead-strategy`,
  `ui-ws-brief-reset-qa-lead-strategy`). A decision fetches and re-renders (no page reload); a finished
  run re-renders; a role card's stop button never claims a strategy run; text is plain (textContent). A
  server without the `strategy` field shows no panel instead of an error.
- **Docs**: `docs/mock-project-guide.md` "The strategy step" (run the lead's step, read the proposal,
  accept or edit, then run the analyst; `strategy-decide`, `run-role qa-lead --step strategy`,
  `strategy-decision.json`, `decide the test strategy first`); `control/README.md` the new routes and the
  `step` field; `docs/mock-project-decisions.md` "Phase 7B-2".
- **Tests** (names contain `workspace` and `strategy`, 9 tests): `scripts/test/workspace-strategy.test.ts`
  (5: the installed brief and its reset by refresh; the step run, its record and refusals; accept/edit/
  stale; the analyst gate and prompt; refresh keeps both files), `control/test/workspace-strategy-api.test.ts`
  (3: the view, the header, the decision and a bad edit; the step, the analyst gate and one run at a time;
  a non-JSON proposal never crashes the view and the brief route), and
  `control/test/workspace-strategy-browser.test.ts` (Playwright: the panel, accept as proposed, then drop
  `api` and add `regression` and save, checking the state word and both files on disk). Every test uses a
  fake `claude` first on PATH where a run can start, and a temporary workspace outside the repository.

## Verified

- `node --test` on the three new files: 9/9.
- `npm test`: 254/254 (was 245; +9; one browser test flaked once under parallel load and passes alone and in the next full run).
- `./scripts/privacy-check.sh`: OK (514 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks: init installs the six briefs (five roles + the strategy one); `strategy` is `none`;
  `strategy-decide --accept` without a proposal is refused with `not proposed`; a fake-claude strategy run
  records `step: strategy`, usd 0.5 and leaves the lead's role card on its review run; the analyst is
  refused until a decision and gets the extra prompt sentence after it; a new proposal makes the decision
  stale. Two 7A own-test assertions were updated for the new shape (the tasks folder now has six briefs;
  the no-workspace status view carries `strategy: { exists: false }`); the 7A gate itself is unchanged and
  passes.

## Gate

- `./gates/run.sh 7b2` -> GATE PASSED: phase 7b2 (8/8: the installed strategy brief; the step run and its
  record; accept/edit/stale; the analyst gate; refresh keeping both files; the HTTP side; the panel ids;
  the docs and the own tests), twice (once before and once after the report's final numbers).
- Older gates, one at a time: 7b1, 7a, 7-0, 6d, 6c, 6b, 6a, 5b, 5a, 4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c,
  2b, 2a, 1c, 1b, 1a, 0 -> all GATE PASSED.
- `npm test` -> 254/254; `./scripts/privacy-check.sh` -> OK (514 files scanned); `./scripts/hygiene.sh` ->
  HYGIENE: clean.

## Not verified / incident

- **One accidental real `claude` call during a manual smoke check.** While smoke-testing the new
  `run-role qa-lead --step strategy` by hand I did not put the fake `claude` first on `PATH`; the command
  ran once on the owner's Claude login in a temporary workspace and exited successfully. It was not part
  of the gate or of any test, every automated check used the fake stub, and no further manual run was made
  without the stub. The owner should treat it as plan usage and as a process error; it did not touch the
  repository or any real workspace.
- No model or API key was used by the gate or by the tests (the fake `claude` stands in).
- The owner's UI flows were exercised with Playwright, not by hand; the owner may still want to click
  through the panel once with their own login.

## Questions

- none.

## Decisions

- The strategy step is a separate brief and run, not a sixth role; the five role briefs, the roster and
  the role settings are untouched (and so is `arena build`).
- The proposal and the decision are separate files; the decision stores the proposal's sha and the state
  is derived from it (`stale` when the lead proposes again). Refresh keeps both.
- The analyst gate is the only gate, it needs a proposal to exist, and the server checks it before
  spawning; no other role changes.
