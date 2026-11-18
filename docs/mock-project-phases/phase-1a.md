# Phase 1A: control plane, simulated clock, tracker and chat data, fetch from YAML

**Goal:** one command line tool (`control/cli.ts`) that sets a simulated clock, applies named scenarios and shows the tracker as it looked at a point in time; real mock data for tracker, chat and documents; `scripts/fetch.ts` able to read all of it.
**Read first:** README rules, brief sections 5.1, 5.4, 6. Phase 0 must be done.
**Done when:** `./gates/run.sh 1a` prints `GATE PASSED: phase 1a` and `./gates/run.sh 0` still passes.

## The contracts (match them exactly)

### State
`$MOCK_STATE_DIR/state.json` (default `.mock-state/state.json`):
```json
{ "scenario": "alpha", "clock": "2026-03-05T08:00:00.000Z" }
```
Both keys can be `null`. If the file or the folder does not exist, treat both as `null` (create the folder when writing).
"Now" for every tool = `state.clock` if it is not null, otherwise the real time.

### Commands of `node control/cli.ts`
| Command | What it does | Output (stdout) | Exit |
|---|---|---|---|
| `clock set <iso>` | store the clock (normalised with `new Date(iso).toISOString()`) | `clock set to <iso>` | 0; 1 if the date is invalid |
| `clock now` | print the current simulated time | exactly the ISO string, e.g. `2026-03-05T08:00:00.000Z` | 0 |
| `clock advance <n><unit>` | add time; units `m` (minutes), `h` (hours), `d` (days); example `90m`, `3h`, `1d`. If no clock is set yet, start from real now | `clock now <iso>` | 0; 1 if the duration is invalid |
| `scenario list` | one scenario name per line (the folder names inside `$SCENARIOS_DIR` that contain a `scenario.yaml`) | names | 0 |
| `scenario apply <name>` | validate, then set `state.scenario = name` and `state.clock = scenario.clock` | `applied <name>` | 0; 1 with a clear message on stderr if anything is invalid |
| `scenario status` | print the state as **JSON** | `{"scenario":"alpha","clock":"..."}` | 0 |
| `scenario reset` | set both keys to `null` | `reset` | 0 |
| `tracker validate` | validate the base tracker (rules below) | `tracker OK: <n> tickets, <m> sprints` | 0; 1 with every problem on stderr |
| `tracker effective --json` | print the tracker **as it is at "now"**, with the active scenario overlay merged | JSON `{ "tickets": [ ... ] }` | 0 |
| `registry validate` | validate `$BUGS_REGISTRY` (rules below) | `registry OK: <n> entries` | 0; 1 with problems on stderr |

Errors go to stderr, one problem per line, and must **name the offending value** (for example `unknown bug id: NOPE-bug`).

### Scenario file `$SCENARIOS_DIR/<name>/scenario.yaml`
```yaml
name: alpha                      # must equal the folder name
description: Some text
clock: "2026-03-05T08:00:00Z"    # valid ISO date
backend:
  modes: [test-mode]             # ids from the registry with kind: mode
  bugs: [TEST-bug-one]           # ids from the registry with kind: bug
integrations:                    # optional, free form for now
  payment: { mode: none }
surfaces:                        # optional
  web:    { bugs: [] }
  mobile: { bugs: [] }
tracker: overlays/tracker.yaml   # optional, path relative to the scenario folder
chat: overlays/chat.yaml         # optional
```
Validation errors: missing `name`/`description`/`clock`; `name` differs from the folder; invalid clock; a mode id that is not in the registry or not `kind: mode`; a bug id (in `backend.bugs` or `surfaces.*.bugs`) not in the registry or not `kind: bug`; an overlay path that does not exist. Unknown extra keys are allowed.

### Registry file `$BUGS_REGISTRY`
A YAML list. Each entry:
```yaml
- id: BE-stale-price
  kind: bug                       # bug | mode
  surface: be                     # web | ios | android | mobile | be | integration
  summary: One sentence.
  caught_by_cases: []             # optional list of case ids
  expected_failure_class: app     # optional: app | selector | env | test | driver
  severity: medium                # optional: low | medium | high
```
Rules: ids are unique; `id`, `kind`, `surface`, `summary` are required; `kind` and `surface` must be one of the listed values.

### Tracker file `$MOCK_TOOLS_DIR/tracker/project.yaml`
The format is in brief section 6, with **two extra fields per ticket**: `created_at` (ISO) and `initial_status` (a status). `status` is the status **after all history events**.
Validation rules (collect all problems, then print them):
1. `statuses` is a non-empty list, and every ticket `status` / `initial_status` / history `to` / `from` is in it. The message must contain the bad value (for example `invalid status: weird`).
2. `type` is one of `story`, `bug`, `task`, `chore`.
3. `key` matches `TM-<number>` and is unique. A repeated key prints a line containing the word `duplicate` and the key.
4. `created_at` is a valid date. History events are in ascending `at` order and none is earlier than `created_at`.
5. If `sprint` is set, it is an id from `sprints`.
6. **Consistency:** replaying the status history from `initial_status` ends at `status`. If not, print `status mismatch for <key>`.

### The "effective view at time T" (`tracker effective --json`)
1. Start from the base tracker; merge the overlay of the active scenario (`state.scenario`), if any (rules below).
2. Keep only tickets with `created_at <= T`.
3. For each kept ticket: `status` = `initial_status`, then apply, in order, every history event with `field: status` and `at <= T` (set status to its `to`). Keep only history events with `at <= T` and only comments with `at <= T`.
4. Output each ticket with at least these keys: `key, type, summary, status, priority, labels, sprint, description, acceptance_criteria, comments, history, created_at`.

### Overlay merge (tracker overlay file has the same `tickets:` list shape)
For each overlay ticket:
- key exists in the base: copy every scalar field from the overlay over the base ticket (except `key`); **append** overlay `comments` and `history` to the base lists (then sort each by `at`); replace `labels` if given.
- key does not exist: add the ticket as it is.
Chat overlay (`channel:` + `messages:`): append the messages to the channel with that name (create the channel if it does not exist).

### Chat files `$MOCK_TOOLS_DIR/chat/<channel>.yaml`
```yaml
channel: general
messages:
  - { at: 2026-03-04T09:00:00Z, author: riley, text: "Build 12 is on the test track." }
```
Optional `thread: [ { at, author, text } ]` inside a message.

## Tasks (in order, with a small check after each)

1. **Shared module** `control/lib.ts`: read the five environment variables (defaults from the README), load a YAML file with the `yaml` package, read and write `state.json`, a function `now()`, and a function `parseDuration("90m")`. Check: write a 10-line script that prints `now()`.
2. **Clock commands** in `control/cli.ts`: `clock set|now|advance`. Check: run them by hand with `MOCK_STATE_DIR=/tmp/x`.
3. **Registry**: `control/registry.ts` with `loadRegistry()` and `validateRegistry()`; command `registry validate`. Then create the real `bugs/registry.yaml` with exactly these 9 entries (all `surface: be`; the 6 `BE-*` ones are `kind: bug`, the two `MODE-*` ones `kind: mode`; write a good one-line `summary` for each):
   `BE-pagination-off-by-one`, `BE-oversell-race`, `BE-stale-price`, `BE-campaign-expired-applied`, `BE-campaign-stacks-twice`, `BE-rounding-error`, `BE-duplicate-webhook-double-credit`, `MODE-slow-search`, `MODE-error-category`.
   Check: `node control/cli.ts registry validate` prints `registry OK: 9 entries`.
4. **Tracker**: `control/tracker.ts` with `loadTracker()`, `validateTracker()`, `mergeOverlay()`, `viewAt()`; commands `tracker validate` and `tracker effective --json`.
5. **Scenario commands**: `control/scenario.ts` with `listScenarios()`, `validateScenario()`, `applyScenario()`; commands `scenario list|apply|status|reset`. Check against the gate fixtures:
   ```bash
   MOCK_STATE_DIR=/tmp/s SCENARIOS_DIR=gates/fixtures/scenarios BUGS_REGISTRY=gates/fixtures/bugs/registry.yaml MOCK_TOOLS_DIR=gates/fixtures/tools node control/cli.ts scenario apply alpha
   ```
6. **Real tracker data** `mock-tools/tracker/project.yaml` for the shop **TokenMart** (an online marketplace). Write by hand, realistic and boring:
   - at least **12 tickets** (`TM-101` upwards), each of the 4 types, **every one of the 6 statuses used at least once**, at least **2 sprints** (one active), most tickets with 1 to 3 acceptance criteria written as `"AC1: ..."`;
   - topics: sign in, product search and filters, product detail, cart, campaign codes, checkout, payment, order tracking, returns, profile;
   - realistic history (status changes with timestamps in March 2026) and a few harmless comments;
   - **keep this baseline clean**: no prompt-injection text, no secrets, no contradictions between tickets. Those are added later through scenario overlays.
   - **formatting the gate relies on:** a ticket's final status on its own line, unquoted, e.g. `status: ready for test` or `status: QA failed`; each ticket starts with `- key: TM-101`; each sprint as `- { id: S12, name: Sprint 12, start: 2026-03-02, end: 2026-03-13, active: true }`.
   Check: `node control/cli.ts tracker validate` passes.
7. **Real chat data** `mock-tools/chat/*.yaml`: at least **2 channels** (for example `general`, `mobile-releases`), at least **15 messages in total**, harmless project talk (build numbers, a question about a ticket, a staging restart). Clean baseline again. Write every message as one line: `- { at: 2026-03-04T09:00:00Z, author: riley, text: "..." }` (the gate counts lines that start with `- { at:`).
8. **Real source documents** `mock-tools/docs/prd.md`, `api-spec.md`, `design-notes.md`. Look at `fixtures/docs/*.md` for the **numbered statement style** (`§1.1 text`, one per line, headings like `### §1 Sign-in`). Write them for TokenMart (shop, cart, checkout, returns, campaigns). Counts: **at least 15** statements in `prd.md`, **8** in `api-spec.md`, **5** in `design-notes.md`. The three documents must **agree** with each other (conflicts come later). Each document starts with one line saying who owns it (fake roles such as "Owner: Product").
9. **fetch from YAML**: extend `scripts/fetch.ts` with a new option `--source yaml`. Without `--source`, the script behaves exactly as today (old fixtures), because `demo.sh` depends on it. With `--source yaml`:
   - read the tracker (effective view, scenario overlay merged) and the chat files (overlay merged) from `$MOCK_TOOLS_DIR`;
   - window: `until` = `--until` or "now"; `since` = `--since` or `until - 24 hours`;
   - include a ticket if it has an event in `[since, until]` (created, a history event, or a comment); show its `status` at `until`; `changes` = history events inside the window as `{at, field, from, to}`; `comments` = comments inside the window as `{id, author, at, body}`; also output `acceptanceCriteria` (camelCase, the list from `acceptance_criteria`), `key, type, summary, labels, priority, description`;
   - chat: `[ { "channel": "general", "messages": [ { "ts", "author", "text" } ] } ]` with only messages inside the window;
   - then do exactly what the old code does: build `casesByTicket`, flag `injectionSuspects`, run the redaction over the whole JSON, add `window` and `redaction: { hits }`, write to `--out` or the default path;
   - the output must not contain the secret string from the gate fixture.
   Reuse the existing functions (`redact`, `looksLikeInstruction`, the case mapping). Do not copy-paste the old code twice: move shared code into small functions in the same file.
10. **Run the gate**: `./gates/run.sh 1a`. Fix the first failing test, run again. Then `./gates/run.sh 0` and `npm test` and `./scripts/privacy-check.sh`.
11. Add your own small tests in `control/test/*.test.ts` (at least 6: clock, duration parsing, registry rules, tracker replay, overlay merge, scenario validation) and make `npm test` run them.

## Do not
- Do not change how `scripts/fetch.ts` works without `--source yaml`.
- Do not put injections, secrets or contradictions in the base data.
- Do not edit `gates/` or `.claude/`.

Write the report in the format from the README.
