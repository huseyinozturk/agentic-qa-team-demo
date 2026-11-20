# Phase 6C: run the agents on the owner's Claude login, and report what each role used

**Goal:** the real agents can run on the owner's **Claude subscription login** (`claude auth login`, no `ANTHROPIC_API_KEY`), and every run produces a **per-role usage and cost report**: which agent used how many tokens, how long it ran, how many turns, and what that is worth at API prices. The API-key path stays exactly as it is and stays the default. Nothing here calls a model in the gates: a **fake `claude`** stands in.
**Read first:** `docs/mock-project-phases/lessons.md`, README rules, `scripts/run-agent.sh`, `scripts/demo-bench.sh`, `scripts/arena.ts`, `scripts/cost-summary.ts`, `docs/qa-team/roster.json`, `docs/qa-team/prices.json`, `control/ui/server.ts`, `control/ui/app.js`, `docs/mock-project-guide.md`, phases 5B and 6B. Phases 0 to 6B must be done. Run `claude --help` and `claude auth status --help` (they call no model) before you design the flags.
**Done when:** `./gates/run.sh 6c` prints `GATE PASSED: phase 6c`, gates 6b down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies.

## Decisions already made (do not reopen)
- **Opt-in, never automatic.** Subscription mode is used only when the owner asks for it: `QA_AUTH=subscription` in the environment, `--auth subscription` on `demo-bench.sh` / `demo.sh`, or `"auth": "subscription"` in the UI's run request. Without it nothing changes: the API key is required, exactly as today (the existing gates must keep passing unmodified, and a machine that is logged in but has no key must still get exit 2, never a silent switch to the subscription). `QA_AUTH=api` is the explicit form of the default. Any other value is exit 2.
- **What "logged in" means.** `claude auth status` prints JSON with a boolean `loggedIn` (it also prints an email and an organisation: never copy, log or show those). Subscription mode requires `loggedIn` to be `true`; otherwise exit 2 with a message that names `claude auth login`. Do not use `--bare` (it skips the login).
- **No key leaks into a subscription run.** In subscription mode the agent's environment has **no** `ANTHROPIC_API_KEY`, even if the parent has one (a key in the environment would silently switch the billing to the API). In API mode the behaviour is unchanged.
- **Isolation from the owner's own setup.** Every agent call (both auth modes) is started with `--setting-sources project,local`, `--strict-mcp-config`, `--disable-slash-commands` and `--no-session-persistence`, so the owner's user-level settings, MCP servers, skills and plugins do not reach the agents and the bench does not fill the owner's session history. If `claude --help` shows that one of these flags does not exist or does not do that, tell me in the report and do not invent a replacement. Say in the decisions file what still reaches the agents (for example a user-level `CLAUDE.md`, if the help text does not exclude it).
- **What the money means in each mode.** `total_cost_usd` from `claude -p --output-format json` is the cost at API prices. With an API key that is what is billed. On a subscription it is **API-equivalent**: nothing is billed per token, but the usage counts against the plan's limits. Every message, report and page says which of the two it is (`billed` or `api-equivalent`). The per-role `--max-budget-usd` cap stays in both modes.
- **Where the numbers come from.** Only from what `claude` reports per call (usage, cost, duration, turns). No estimating, no price table lookups for live rows.

## Task 1: `scripts/run-agent.sh`
- Auth selection as above, printed as one line `run-agent: auth=<api|subscription> (<billed|api-equivalent>)`. Missing `claude`, missing key in API mode, not logged in in subscription mode, a bad `QA_AUTH`: exit 2 with a clear message each (the existing messages stay as they are).
- The five isolation flags on every call.
- `docs/qa-team/cost.tsv` keeps its 8 existing columns **in the same order** and gets 5 new ones at the end: `cache_read_tokens`, `cache_creation_tokens`, `duration_ms`, `turns`, `auth`. Values come from the JSON result (`usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`, `duration_ms`, `num_turns`; missing fields are `0`). If the file exists with the old header, rewrite it with the new header and pad the old rows with empty cells (never lose a row). `mode` stays `live`; `auth` is `api` or `subscription`.
- `scripts/cost-summary.ts` and everything else that reads `cost.tsv` keeps working on both header forms.

## Task 2: `scripts/cost-report.ts`
`node scripts/cost-report.ts [--tsv <file>] [--json]` (default file `docs/qa-team/cost.tsv`; exit 1 with a message if there is none). Table to stdout, or with `--json`:
`{ "basis": "billed" | "api-equivalent" | "mixed", "roles": { "<role>": { "runs", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "usd", "duration_ms", "turns" } }, "total": { same fields } }`. `basis` is `api-equivalent` when every row is subscription, `billed` when every row is api (or has no `auth` cell: old rows), `mixed` otherwise. Totals are exact sums. The table names the basis in its header line and the usd column.

## Task 3: the bench
In agents mode of `scripts/demo-bench.sh`:
- the same auth selection (the money gate and its message stay: they contain `worst case $<sum>` and `--classic`; in subscription mode the message says the amount is API-equivalent and counts against the plan limits, and that the login is checked, not a key); the `--auth <api|subscription>` option sets `QA_AUTH` for the roles.
- after the pre-checks, one line `AUTH <api|subscription>`. The first line `MODE bench ...` does not change.
- after the roles ran and the bundle is collected: write `cost.json` (the `--json` report of the arena's `cost.tsv`) into the bundle, and print `COST total_usd=<two decimals> basis=<billed|api-equivalent|mixed> roles=<number of roles with a row>` before `Demo complete.` (which stays the last line). The bundle's `cost.tsv` is already collected; make sure it now carries the new columns.

## Task 4: the UI
On the 6B run panel (same rules: test ids on everything, no network resources):
- `GET /api/auth` → `{ "mode": "api" | "subscription", "apiKeyPresent": <bool>, "loggedIn": <bool|null>, "authMethod": <string|null> }` where `mode` is what a run would use by default (`QA_AUTH` or api), `apiKeyPresent` is whether the server's environment has a non-empty key (**never the key**), `loggedIn` comes from `claude auth status` (null when `claude` is missing; the call has a 10 s timeout and its answer may be cached for 30 s). Never return the email, organisation or any other field of that output.
- `POST /api/run` accepts `"auth": "api" | "subscription"` (default: `QA_AUTH` of the server or api); the run is started with `--auth <x>`. Subscription without a login, or API without a key, ends the run `failed` with the script's message.
- `GET /api/run/<id>` gains `"cost"`: the run's `cost.json` or `null`.
- Page: `ui-run-auth` (select: API key / Claude login), `ui-auth-status` (what `/api/auth` says: "API key present", "logged in", never secrets), `ui-run-cost-table` (per role: tokens in/out/cache, minutes, turns, usd, with the basis written in the header; and a total row). The cost box text (`ui-run-cost`) follows the selected auth: billed worst case for API, "API-equivalent, counts against your plan limits" for the login.
- The guide gets a section "Running the agents on your Claude login" (how to log in, how to start a run in each mode, what the numbers mean, what the isolation flags do and what still reaches the agents) and "Reading the cost report".

## Task 5: tests and docs
- At least **8** own tests (no model: a fake `claude` on the PATH): auth selection in all combinations, the key absent from the child's environment in subscription mode, the five flags, the tsv columns and the migration of an old file, `cost-report` sums and basis, the bench lines `AUTH` and `COST`, `GET /api/auth` never leaking, the UI run with `auth: subscription` returning a `cost` table.
- `README.md` (one line), `control/README.md` (`/api/auth`, the `auth` field, `cost`), `docs/mock-project-decisions.md` heading `Phase 6C` (opt-in, no key leak, isolation flags and what still leaks, basis of the numbers).

## Task 6: run everything
```bash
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
ONE AT A TIME; never two sweeps at once (shared ports). Stop any UI server you started yourself before running the gate. Never run a real `claude` call (`claude -p`) while testing: only `claude --help` and `claude auth status` are allowed.
