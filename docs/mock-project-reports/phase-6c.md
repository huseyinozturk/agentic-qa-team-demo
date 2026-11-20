# PHASE 6C REPORT

Built:
  scripts/run-agent.sh           - (Task 1) the two auth modes, opt-in and never automatic: QA_AUTH=api|subscription
                                     (default api, anything else exit 2). api: the key is required, exactly as
                                     before. subscription: `claude auth status` must say loggedIn true (checked
                                     without the key in the environment, and --bare is not used - it would skip
                                     the login), else exit 2 naming `claude auth login`. One line per run:
                                     `run-agent: auth=<api|subscription> (<billed|api-equivalent>)`. In
                                     subscription mode the agent's environment has NO ANTHROPIC_API_KEY even if
                                     the parent has one (a present key would silently switch the billing to the
                                     API); api mode is unchanged. Every call, in both modes, carries the five
                                     isolation flags: --setting-sources project,local, --strict-mcp-config,
                                     --disable-slash-commands, --no-session-persistence (plus the existing
                                     --settings and --max-budget-usd) - each verified against `claude --help`
                                     before use. cost.tsv keeps its 8 original columns in their order and gains
                                     5 (cache_read_tokens, cache_creation_tokens, duration_ms, turns, auth)
                                     from the JSON result (missing fields are 0); an old 8-column file is
                                     rewritten with the new header and every old row padded - never lost. A
                                     COST_TSV override (default unchanged) lets the tests write their rows
                                     somewhere private instead of the owner's log.
  scripts/cost-report.ts         - (Task 2) the per-role usage and cost report: `node scripts/cost-report.ts
                                     [--tsv <file>] [--json]` (default docs/qa-team/cost.tsv; exit 1 with a
                                     message if there is none). Exact sums per role and total (runs, tokens
                                     in/out, cache read/creation, usd, duration_ms, turns); the basis is named
                                     everywhere: api-equivalent when every row is subscription, billed when
                                     every row is api (old rows without an auth cell count as api), mixed
                                     otherwise - the same lowercase tokens in the table header and in the JSON.
  scripts/demo-bench.sh         - (Task 3) `--auth <api|subscription>` (default QA_AUTH or api, bad value
                                     exit 2) sets the mode for the roles. The money gate keeps its shape
                                     (worst case $<sum> and --classic); in subscription mode it says the
                                     amount is API-equivalent, counts against the plan limits, and that the
                                     login is checked, not a key. The subscription login is pre-checked like
                                     the api-mode key: not logged in -> exit 2 with run-agent's message before
                                     anything runs. One `AUTH <api|subscription>` line after the pre-checks
                                     (MODE stays first). After the roles and the collect: cost.json (the
                                     --json report of the arena's cost.tsv) written into the bundle, and
                                     `COST total_usd=<two decimals> basis=<billed|api-equivalent|mixed>
                                     roles=<n>` printed before `Demo complete.` (still the last line). The
                                     recorded story prints neither line.
  control/ui/server.ts           - (Task 4) GET /api/auth -> { mode, apiKeyPresent, loggedIn, authMethod }:
                                     mode is what a run would use (QA_AUTH or api), apiKeyPresent only whether
                                     (never the key), loggedIn from `claude auth status` (10 s timeout, cached
                                     30 s, null when claude is missing) - only loggedIn and authMethod are
                                     ever read out of that answer; the e-mail and organisation are never
                                     copied, logged or shown. POST /api/run accepts "auth" (bad value 400)
                                     and starts the bench with --auth <x> (and QA_AUTH); GET /api/run/<id>
                                     gains "cost": the run's cost.json or null. The 202 answer names the auth.
  control/ui/index.html, app.js - (Task 4) the run panel grows: ui-run-auth (API key / Claude login),
                                     ui-auth-status (what /api/auth says: "API key present", "logged in" -
                                     never a secret), ui-run-cost-table (per role: tokens in/out, cache read
                                     and creation, minutes, turns, usd, with the basis in the header and a
                                     total row, from the run's cost). The cost box text (ui-run-cost) follows
                                     the selected auth: the billed worst case for the key,
                                     "API-equivalent, counts against your plan limits (nothing is billed per
                                     token)" for the login. The start request carries the auth.
  control/test/ui-auth.test.ts,
  scripts/test/run-agent-auth.test.ts,
  scripts/test/cost-report.test.ts,
  scripts/test/bench-auth.test.ts - (Task 5) 11 tests, no model (a fake claude answers `auth status` and
                                     `-p`, records its environment and arguments, never makes a request):
                                     auth selection in every combination (bad QA_AUTH, missing claude, api
                                     without a key, api with a key, subscription not logged in, subscription
                                     logged in); no ANTHROPIC_API_KEY in a subscription run's child
                                     environment (the parent has one, to prove it); the five isolation flags
                                     in both modes; the tsv columns from the JSON result and the old-file
                                     migration without losing a row; cost-report exact sums and the three
                                     bases, the old 8-column header (no auth cell -> billed, new columns 0),
                                     the missing file exit 1, bad flags exit 2; the bench lines AUTH and COST
                                     in both modes with cost.json in the bundle (basis follows the auth, no
                                     key in subscription calls, the key in api calls), the login pre-check,
                                     the money gates, the bad --auth, and the recorded story printing
                                     neither line; GET /api/auth never leaking (the fake login answer carries
                                     a fake e-mail and organisation - neither may appear); the UI run with
                                     auth: subscription ending done with its cost table (basis api-equivalent,
                                     five roles, exact totals) and the api run unchanged (key carried).
  docs/mock-project-guide.md    - (Task 5) "Running the agents on your Claude login" (how to log in, how to
                                     start a run in each mode, what the numbers mean, the isolation flags
                                     and what still reaches the agents) and "Reading the cost report"
  control/README.md, README.md,
  docs/mock-project-decisions.md - (Task 5) /api/auth, the auth field and cost in the API list; one line in the
                                     README; "Phase 6C" in the decisions: opt-in, no key leak, the isolation
                                     flags and what still leaks, the basis of the numbers, the
                                     backwards-compatible cost log

Commands run (results):
  claude --help, claude auth status --help    -> both call no model; the five flags exist and do what the
                                                phase says (--setting-sources, --strict-mcp-config
                                                "Only use MCP servers from --mcp-config",
                                                --disable-slash-commands "Disable all skills",
                                                --no-session-persistence "sessions will not be saved to
                                                disk"). `claude auth status` prints JSON with a loggedIn
                                                boolean (and an e-mail and organisation: never copied, logged
                                                or shown by any of my code; I saw them once to confirm the
                                                format and will not repeat them anywhere)
  node --test scripts/test/run-agent-auth.test.ts  -> 3/3 (after three of my own test bugs: the messages are
                                                echoed to stdout not stderr; the "missing claude" PATH also
                                                removed bash; and I forgot QA_AUTH=subscription in two
                                                cases - the default api correctly demanded the key)
  node --test scripts/test/cost-report.test.ts    -> 3/3 (after fixing my own argument parser: it rejected
                                                the --tsv value as an unknown positional)
  node --test scripts/test/bench-auth.test.ts     -> 2/2 (two full stub bench runs, one per mode, ~6 s each)
  node --test control/test/ui-auth.test.ts        -> 3/3 (after fixing the 202 answer to name the auth, and
                                                reordering my waits so a failed assert cannot leave a run
                                                going into the next test)
  ./gates/run.sh 6c                               -> two runs to green: (1) the cost table must name the basis
                                                with the lowercase tokens (api-equivalent, not
                                                "API-equivalent: ..."), and (2) the bench must pre-check the
                                                subscription login (exit 2 with run-agent's message before
                                                anything runs), not let the first role fail mid-run -> both
                                                fixed, my own tests updated and extended -> GATE PASSED:
                                                phase 6c (10/10)
  earlier gates (6b ... 0, one at a time,
    waiting for quiet ports before each)          -> all GATE PASSED
  npm test                                        -> 215/215 (was 204; +11)
  ./scripts/privacy-check.sh                      -> OK (472 files scanned)
  ./scripts/hygiene.sh                            -> HYGIENE: clean (no UI server, no stack, no temp folder)

Gate:
  ./gates/run.sh 6c -> GATE PASSED: phase 6c
  (10/10: auth selection opt-in with the default unchanged; subscription needs a login and says how to get
   one; every call isolated in both modes; the five tsv columns and the old-file migration; cost-report sums
   and bases; the bench AUTH and COST lines with cost.json in the bundle, the money gates, the login
   pre-check, defaults unchanged; the page's auth selector, status and cost table; GET /api/auth telling the
   state and never leaking; a UI run on the login returning the per-role cost; docs and own tests. A fake
   claude stands in everywhere - no model was called.)

Earlier gates:
  ./gates/run.sh 6b -> GATE PASSED | 6a -> GATE PASSED | 5b -> GATE PASSED | 5a -> GATE PASSED |
  4d -> GATE PASSED | 4c -> GATE PASSED | 4b -> GATE PASSED | 4a -> GATE PASSED | 3d -> GATE PASSED |
  3c -> GATE PASSED | 3b -> GATE PASSED | 3a -> GATE PASSED | 2c -> GATE PASSED | 2b -> GATE PASSED |
  2a -> GATE PASSED | 1c -> GATE PASSED | 1b -> GATE PASSED | 1a -> GATE PASSED | 0 -> GATE PASSED
  npm test -> 215/215
  ./scripts/privacy-check.sh -> OK (472 files scanned)
  ./scripts/hygiene.sh -> HYGIENE: clean

Not verified:
  no real claude call was run: only `claude --help` and `claude auth status` (both model-free) were executed;
  every agents path in the tests used a fake claude, and no money was spent. The owner's real subscription run
  (`claude auth login`, then `--auth subscription`) is theirs to do - everything up to it (the login check,
  the isolated call shape, the reports) is covered by the tests with the fake. The API-key live path was not
  exercised against a real model either (it is unchanged and still the default).

Questions:
  none - all five isolation flags exist in the installed CLI's help text and do what the phase says, so no
  replacement had to be invented. What still reaches the agents (a user-level CLAUDE.md via auto-discovery,
  the project/local settings, the runner's environment) is written in the decisions file and the guide.

Decisions:
  docs/mock-project-decisions.md "Phase 6C": opt-in and never automatic, no key leak into a subscription
  run (not even the login check), the isolation flags with what still leaks, the basis of the numbers named
  everywhere, and the backwards-compatible cost log (plus the COST_TSV override for private test rows).
