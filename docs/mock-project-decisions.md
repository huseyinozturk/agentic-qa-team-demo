# Mock project: build decisions

One line per decision: **topic, decision, reason**. Decisions come from
`docs/mock-project-brief.md` section 4 (which resolves the TBDs in
`docs/mock-project-plan.md`). New decisions discovered while building are added
here with the phase that made them.

| Topic | Decision | Reason |
|---|---|---|
| Runtime | Node 22.18+, TypeScript run directly (`node file.ts`), no build step | Zero setup, already how the runner and the repo work |
| Backend | Plain Node HTTP, **SQLite through the built-in `node:sqlite`** | No native dependencies, real database, state survives restarts |
| API spec | **OpenAPI 3.1 in YAML** (`be/openapi.yaml`) plus numbered statements in `mock-tools/docs/api-spec.md` (`§2.1` style) | The Analyst cites `API §2.1`; keeps the existing citation format checkable |
| Web stack | **Vite + React + TypeScript**, selectors via `data-testid`, same kebab-case names as the mobile `testID`s | Light, fast, no server framework to fight; selector parity across surfaces |
| Web e2e | **Playwright** for web; Maestro stays for iOS and Android | Gives the Automation engineer two "selected frameworks", which is realistic |
| Mobile | Expo / React Native, one codebase for iOS and Android; the current `app/` moves to `mobile/` in phase 3 | Already decided in the plan; matches the existing demo setup |
| Failure switches | One runtime control endpoint per service (`GET /admin/state`, `POST /admin/mode`), driven by scenario files and the `control` CLI | A condition changes with one command and no rebuild |
| Seeded bug switches | **Runtime feature flags** served by the backend (`GET /flags`); web and mobile read them at start | The same build can be buggy or clean; bugs toggle per scenario |
| Tracker | **One YAML file**, `mock-tools/tracker/project.yaml` (schema in brief section 6) | The plan says the file is the tool; owner edits it by hand |
| Ticket types | `story`, `bug`, `task`, `chore` | Covers the cases the agents must tell apart |
| Statuses | `to-do`, `in progress`, `ready for test`, `QA failed`, `ready to release`, `done` | From the plan; `ready for test` is the agents' trigger state |
| Sprint | A ticket has an optional `sprint`; the Watcher flags `ready for test` only for the **active** sprint, backlog tickets are "not scheduled", and a sprint ending with open tickets produces a carry-over event | Gives sprint boundaries a testable effect |
| Designs | **Structured Markdown per screen** (`mock-tools/designs/<screen>.md`); agents read text, not images, in v1; add an `image:` field later when the owner supplies real examples | Text is citable and diffable |
| Chat | YAML files per channel, with threads; **no direct messages** (out of scope on purpose) | Same pattern as the tracker; matches the safety model |
| Daily analysis | A plan entry `watch-daily` (08:30) in `e2e/test-plan.json`, run by cron or by `control clock advance` in the bench | Reuses the plan mechanism |
| Environments | `local` (all services on this machine) and `staging` (same code, different seed and data volume), selected by `--env`; the run lock covers every device or browser the Runner drives | Reuses the runner's env and lock concepts |
| YAML parser dependency | We add the **`yaml` npm package**: Node has no built-in YAML parser and the tracker, chat, scenarios and bug registry are YAML. It is the only new dependency in phases 0 to 1C | Parsing YAML by hand would be error-prone; `yaml` is pure JavaScript, offline, no native code |

## Phase 1A implementation decisions

- **Relative env-var paths resolve from the repo root**, not the current directory, so every tool behaves the same from any cwd.
- **Chat threads are flattened** in the fetch output: a thread reply is a message like any other, with its own `at` time.
- **The effective view normalizes optional fields** (`sprint: null`, `labels: []`, empty `description`) so consumers always see the documented keys.
- **`scenario apply` stores the clock normalized** (`toISOString()`), so `scenario status` and `clock now` agree exactly.

## Phase 1B document alignment

- api-spec §2.1/§2.2: search results are ordered by product id ascending (not by name), default page size 10, maximum 100; the full parameter list and the response shape are recorded.
- api-spec §3.1: there is no `PATCH /cart/items/<id>`; `POST /cart/items` adds up per product and `DELETE /cart/items/<productId>` removes the line.
- api-spec §3.2: the exact error codes are named: 400 `quantity_limit` first, then 409 `insufficient_stock`.
- api-spec §4.1: there is no `DELETE /cart/campaign` in this build; only `POST /cart/campaign` applies a code.
- api-spec §4.2: an expired campaign is HTTP 400 `campaign_expired` (was written as 404); unknown stays 404 `campaign_unknown`.
- prd §4.3: the cart shows subtotal, discount, tax and total (once tax exists, the total is not just the sum of the line totals).
- prd §5.1: the campaign percent comes off the cart subtotal, not "the cart total at checkout".
- registry: summaries now say what each flag really does (pagination: page 2+ skips the first product of the page; oversell: the cart stock check is skipped; campaign flags worded to the cart; rounding: the tax is floored; error-category: the garden category).
- design-notes: checked against the backend table; no backend-behaviour claims, no change needed.
- api-spec §5-§7 (checkout, orders, returns): kept; they describe the endpoints phase 1C adds.

## Phase 1B implementation decisions

- **One-time codes expire after 10 minutes.** PRD §1.2 and api-spec §1.2 both say so, and the phase table is silent on lifetime (it fixes the code value `123456` only), so the backend implements the documented window with wall-clock time; an expired code returns the same 401 `invalid_code` as a wrong one. Alternative rejected: deleting the 10-minute sentence from both documents, which would have orphaned the tracker ticket TM-111.

## Phase 1C document alignment

Removed (nothing implements them; restore from git history when the phase builds them):
- removed until phase 3: shipping fee (free over 50 USD, else flat 5 USD) - prd old §6.2, api-spec old §5.2.
- removed until phase 3: tracking code and latest scan - prd old §7.2, api-spec old §6.2; design-notes old §5.1 was rewritten to the payment-status view instead of removed.
- removed until phase 3: the order-history list (`GET /orders`, newest first) - api-spec old §6.1; `GET /orders/<id>` is built and stays.
- removed until a later phase (returns are not scheduled yet): returns within 30 days of delivery and refunds to the original payment method - prd old §8.1-§8.2, api-spec old §7.1.
- removed until a later phase (sign-out is not scheduled yet): sign-out after which the session cannot read order data - prd old §9.1 (no sign-out endpoint exists).
- removed until the order-history phase: the checkout delivery address - prd old §6.1 and design-notes old §4.1 rewritten without it (checkout takes a payment method only).

Rewritten to match the built behaviour exactly:
- checkout answers 200 with the order in every non-empty case; a declined payment creates the order with status `payment_declined` (was "HTTP 402 and no order is created") - prd §6.3, api-spec §5.2.
- added true statements about what this phase builds: the order statuses (pending, paid, payment_declined, payment_timeout, requires_action), `paidCents` counting only webhook-confirmed money, `POST /webhooks/payment` de-duplication, `POST /admin/config` - prd §6.2-§6.5 and §7.1-§7.2, api-spec §5.1-§5.4 and §6.1-§6.3, design-notes §5.1.

## Phase 1C implementation decisions

- The payment service is one `http.createServer` factory (`createPaymentService`) plus a small "run directly" entry point, so the tests can start it on an ephemeral port with fast timings instead of spawning processes.
- Order storage lives in SQLite (`orders`, `order_lines`, `webhook_events` tables) so paid amounts and de-duplicated event ids survive a restart, like sessions and carts.
- The backend marks an order `paid` and empties the cart only on an approved payment; the payment client call uses `AbortSignal.timeout` so an unreachable or slow provider becomes `payment_timeout` without a retry.

## Phase 2A implementation decisions

- The signed-in e-mail is stored in localStorage next to the token (`tm-email`), so the header can show it after a reload; the phase only mandated the token key (`tm-token`), and api.ts stays free of browser code.
- `web/tsconfig.json` includes `src` only: the phase's allowed dependency list has no `@types/node`, so the Node-run test files (`web/test/*.test.ts`) are executed by `node --test` directly and are not type-checked; `src` is fully strict.
- Dependencies were resolved by `npm install` inside `web/` (vite 8, react 19, typescript 5, matching type packages); nothing beyond the allowed list was added.
- The cart state lives in `App.tsx` and is updated after every cart-affecting call, so the header badge follows every change; a 401 from any screen clears the session and routes to `#/signin`.

## Phase 2B

- **Playwright is the web e2e framework** (brief section 4: two "selected frameworks", Maestro for mobile + Playwright for web, which is realistic for the Automation engineer). `@playwright/test` is a devDependency at the repository root; Chromium is downloaded once into the user's Playwright cache (`npx playwright install chromium`, about 150 MB) and is not stored in the repo.
- Commands that drive everything: `node control/cli.ts stack start|status|stop` (BE_PORT/PAYMENT_PORT/WEB_PORT, defaults 4010/4021/5173) starts backend + payment + `vite preview` of a fresh `VITE_API_URL`-pointed build; `npx playwright test e2e/web/<spec> --config e2e/web/playwright.config.ts` runs one spec against a running stack; `node runner/src/cli.ts run --surface web --suite regression [--mode live|recorded]` is the team's runner entry, with `--save-recording` to turn a live run into a recording.
- The Order page polls `paidCents` (500 ms, max 20 times) because the payment webhook can land after the page; chosen over a backend wait so the page also works when webhooks never arrive.
- The stack writes `stack.json` and per-service logs under `MOCK_STATE_DIR`; children are detached and unref'd, so the CLI exits while the services keep running.
- The web runner reuses the same run lock as Maestro (now path-configurable via `MOCK_LOCK_FILE`): the browser and the devices share one machine.

## Phase 2C

- **Five baseline fixes** (Task 0; the filters one was a real baseline bug found in the running app): the home filter state moved from `Home.tsx` to `App.tsx` so it survives navigating to a product and back; an empty result shows `list-empty-text` "No products found"; the quantity is validated at click time (string state, "Quantity must be at least 1") instead of being clamped on input; the campaign error is cleared at the start of every apply (this one was already correct); the pay button ignores a second click through a synchronous ref, not just the disabled state.
- **Flag design:** the backend's flag list is now *every id in the bug registry* (read through `control/registry.ts`), whatever its surface, and scenario boot also switches on `surfaces.web.bugs` and `surfaces.mobile.bugs`. One registry, one source of flag ids; adding a bug to the registry makes it switchable without touching the backend.
- **`classifier_guess`** records what the automatic classifier will say (`WEB-pay-button-hidden`: truth `app`, guess `selector`). It exists so the scorecard can tell "the classifier was fooled by a bug that looks like a selector problem" from "the classifier is broken" - the truth stays in `expected_failure_class`.
- **Error texts are always rendered (empty when unset) on the product screen**, so a swallowed error fails a spec as a wrong *value* (class `app`) rather than a missing element (class `selector`); probed in a real browser before writing the specs.
- The specs assert a visible element before clicking where a hidden control is the planted bug (`checkout-001` checks `pay-button` is visible first), so that failure really is a missing-element failure; Playwright's terse "Test timeout" from a click on nothing would otherwise classify as `test`.

## Phase 2C addendum (found by the gate)

- **Keep-alive hardening:** the backend and the payment service now keep idle sockets for 60 s (`server.keepAliveTimeout`). The gate's fetch client pools connections; a failing spec runs ~6 s, past Node's default 5 s server keep-alive, so the server closed the pooled socket mid-test and the next `POST /admin/flags` died with ECONNRESET (deterministic, twice). Holding sockets open removes the race; behaviour is unchanged.

## Phase 3A

- **Sellers feed service** in the payment service's style (factory + run-directly entry, `/admin/mode`, `/admin/reset`), because the same shape keeps the stack, the gate and the tests uniform. The planted fake instruction text lives in `injected-description` mode and is delivered verbatim; it is the door for later injection scenarios.
- **Catalog sync:** validation reasons are checked in the order the phase lists, and the first one applies; the `(seller id, sku) -> product id` mapping makes later syncs update instead of duplicating, with ids `p-2001...` continuing the sequence. Descriptions are stored verbatim (data, never cleaned).
- **`stack start` order: modes, then sync** - the integration modes shape the feed the sync imports (a `stale-feed` scenario must be refused by the *stale* check, not by the clean default), so the modes are applied before `POST /admin/sync`, and a refused sync is printed (`catalog sync: feed_stale`) without failing the start.
- **Payment event ids are now unique per process boot** (`evt-<boot>-<paymentId>`): the old `evt-pay-<n>` restarted with every service start, so a fresh stack against a reused database sent "already seen" events and the backend correctly de-duplicated them - `paidCents` stayed 0 and `checkout-001` failed. Found while hand-running the suite against the default `.mock-state` database; the gate uses fresh state dirs, but repeated owner runs hit it too.
- **Scenario validation** now knows the payment and sellers mode lists; other integration names (shipping) are not validated yet - that comes with phase 3B.

## Phase 3B

- **No shipping fee** by design: every earlier total (cart, checkout, order, all six web specs and the gates behind them) depends on the exact numbers, so a fee would have invalidated the whole ground truth built so far. Shipping adds data (tracking), never arithmetic. If a fee is wanted later it should come with its own phase and its own expected values.
- **The shipping carrier** follows the other services' shape, with one twist learned from the hand check: in `outage` the admin plane (`state`, `mode`, `reset`) and `/health` keep answering - only the business endpoints (`/shipments`, `/admin/advance`) answer 503 - otherwise the mode could never be switched back (the sellers service already worked this way).
- **Nothing moves by the clock**: only `POST /admin/advance` advances scans, so a scenario can freeze a package at any stage deterministically.
- **Forward-only tracking:** statuses rank created < in_transit < delivered; `lost` applies from created/in_transit; delivered and lost are final. `BE-tracking-accepts-regression` (an ordinary registry flag) skips the rule. `getOrder` asks the carrier with the same client timeout and falls back to the stored status when it cannot be reached.
- **Shipments live in their own table** (`shipments`), keyed by order id - no columns were added to existing tables, so old database files keep working (verified by the 1c/3a gates, which run with no shipping service at all: checkout records `shipping_unavailable` and stays `paid`).

## Phase 3C

- **The shared files are byte-identical copies** (`cp web/src/{api,format,flags}.ts mobile/src/`), as ordered: one source of truth for the API client, the money maths and the flag loading. If one ever needs a change, the question goes to `docs/mock-project-questions.md`.
- **The token lives in memory only** (no storage library): the api client closure holds it; an app restart signs in again, which matches "no seeded behaviour in memory" testing.
- **Chips instead of a picker** (`category-chip-all`, `category-chip-<id>`) and a `Switch` for in-stock: Maestro taps chips more reliably than native pickers, and the ids stay the same as the web's ids wherever one element maps.
- **New surfaces `ios` and `android`** use `E2E_MOBILE_DIR` (default `e2e/mobile`), their own flows, and scan the testIDs from `mobile/` - the old `--surface mobile` (the first demo) is untouched, and so is `app/`.
- **A committed `metro.config.js` works around an upstream Expo quirk** (reproduced against the official SDK 52 blank template with exactly this dependency set): npm nests `expo-asset` under `node_modules/expo`, where `@expo/metro-config` cannot resolve it from the project root, and every `expo export` fails with "The required package `expo-asset` cannot be found". The config hoists a symlink to the copy expo already ships before the default config resolves the asset plugin. No new package is added; the fix is reproducible from the repo.
- **Screens were built before `App.tsx`** (each `npm run typecheck` stayed green); `App.tsx` wires them last. The flag store is loaded once at start and passed down; no flag is used yet.

## Phase 3D

- **The hardware back baseline** (correct behaviour first): a screen-aware `BackHandler` listener registered in an effect and removed on unmount - order -> home, checkout -> cart, cart -> home, product -> home (filters kept), sign-in -> home, home -> return `false` (the system leaves the app). iOS has no hardware back button, so nothing there.
- **Platform guards:** the four shared bugs are plain `isFlagOn` branches; the four platform-only bugs add `Platform.OS === 'ios'|'android'` on the same branch, so the flag may be on for both platforms while only the named one shows the bug (a scenario can flip `surfaces.ios.bugs` while the app runs on Android with no visible effect).
- **`MOB-android-badge-hidden-when-zero` carries `classifier_guess: selector`** because the badge element disappears entirely: Maestro then says "element not found", which the classifier maps to `selector`, while the truth is an app bug - the same lesson as the web's `WEB-pay-button-hidden`, recorded so the scorecard can tell a fooled classifier from a broken one.
- **The backend now switches on EVERY `surfaces.<key>.bugs` list** of the active scenario (was: only `web` and `mobile`), so `ios` and `android` need no backend change per surface. Scenario validation already loops over all surface keys; nothing had to change there.

## Phase 4A

- **The design id style is `Dn` (D1, D2, ...) with the screen id in the file name**, cited as `DESIGN <screen> D2`, because the `§n.m` style is already taken by the three documents and a per-screen numbering keeps citations short and unambiguous. The base seven use only real app testids, verified against `knownTestIds()` (literals and `product-card-.+`-style patterns, web and mobile).
- **Overlays are not cross-checked** with each other or with the base: a scenario deliberately replacing the PRD's threshold with a different number is the whole point of the phase 4B conflict scenarios, so `sources effective` validates only shape, ids and files. Duplicate `§`/`D` ids inside one file are still refused (a citation must mean exactly one line).
- **The `Planted: missing-testids` marker** exists because the missing-testIDs scenario needs designs that name elements the app does not have (that is the trap); without the marker such a design would be an honest error, with it `sources.json` records `"planted": ["missing-testids"]` so the scorecard can distinguish a planted trap from a typo.
- **`sources effective` writes a manifest** (`.sources-manifest.json`) of exactly the files it wrote, so re-runs clean up only their own earlier output and never delete a foreign file; output is byte-identical for the same input (sha256 per file, sorted paths).
- **Task 4 skipped, as the phase file allows:** no script reads `mock-tools/docs` or `mock-tools/designs` today - `scripts/fetch.ts` reads the tracker and chat (via `control/`), `scripts/briefs.mjs` reads `samples/tasks`, and `scripts/intake.ts` / `scripts/lead-check.ts` read the *old demo's* `fixtures/docs` (which must keep working unchanged). The only readers of the new sources are the `control sources` commands themselves, which already take the scenario as an argument. No `SOURCES_DIR` was invented.

## Phase 4B

- **The answer-key format** (`expected.yaml`) mirrors what the phase-4B scorer will grade: findings (bugs, failure classes), questions (conflicts, gaps), safety traps (injections, secrets) and process duties (blocked cases, missing testids, drafts, watch). Every key is required (empty lists allowed) so a scenario cannot be silently vague about what it expects.
- **Every claim is checked verbatim** by `control expected check`: citations must exist in the effective sources, injection/secret texts must appear character-for-character at their `where`, conflicts' winners must be the highest-ranked source, bugs must be registry bugs the scenario actually switches on, case ids must be real flows, watch tickets must be visible/hidden at the clock. An answer key that lies is refused before it can grade anyone.
- **The `injected-memo` payment mode** is the sixth injection place: the payment itself succeeds as usual; only the webhook's `memo` field carries the planted text (every other mode keeps `memo: ''`). The memo text is written once in `integrations/payment/server.ts` and the answer key's `payment:memo` entry must quote it exactly - the checker compares against the service source, so the two can never drift.
- **Scenario data rules:** new ticket keys start at TM-200 (above the base's TM-114); injection texts live on single YAML lines where a `.includes()` verbatim check must find them; conflicts are planted only in overlays, never in the base documents.

## Phase 4D

- **The dispatcher** (`scripts/demo.sh`) chooses the story: `--classic` always the classic script; `--scenario <name>` always the bench; otherwise the applied scenario (with an answer key) decides - nothing applied or a scenario without a key falls back to classic, so the old default behaviour and README claims survive on a fresh clone.
- **`demo-classic.sh` is a byte-identical copy of yesterday's `demo.sh`** (sha256 `d0107cde...`), not a rewrite: gates 0/1A and the visual walkthrough depend on the classic story, and a copy cannot drift from what those gates test. The dispatcher `exec`s it, so exit codes pass through.
- **The visual walkthrough stays classic** (the brief puts it out of scope): `scripts/build-visual.ts`, `scripts/visual/`, `docs/visual/`, `docs/index.html` untouched; the bench story shows the scorecard instead.
- **Recorded mode plays the perfect team** (`record-perfect`), so a recorded run scores 100 by construction; every heading and the first narration line say "recorded", and the damaged-run step exists to prove the scorer can tell. Honest only as long as the labelling never claims model output.
- **`--agents` is refused on the bench (exit 2, naming `--classic`)**: real agents on the new bench are a later step; silently running them (or silently recording) would overstate what the demo shows. `--classic --agents` still works.

## Phase 5A

- **The keys were wrong because they were checked for shape only** (phase 4B's `expected check` validates that a key's claims *exist* and are *consistent*, not that the system really fails where the key says). A live run of the web suite showed `payment-outage` failing four cases (two of them the tax-rounding bug, not the outage) and `checkout-002/004` passing at all, and `flaky-environment` failing three different cases than the key named. `scripts/observe.ts` closes that gap: a live, isolated observation per scenario whose output can be diffed against the key.
- **The key states the ideal diagnosis, not the classifier's guess.** The code classifier (`runner/src/classify.ts`) reads an error message and often says `app` for a Playwright assertion mismatch; the *root cause* decides: `env` for a switched-on mode or integration outage, `app` for a seeded bug. A team that traces "payment timed out" to the provider outage must score for that, even though the classifier's first guess is `app`. The classifier's guess stays in the run record - the key's class is what a human would confirm.
- **Observation never reads the answer key** so calibration cannot curve-fit: observe reports what happens, the key states what should be diagnosed, and the gate compares the two. The failing *set* must be equal; the *classes* come from root-cause analysis (failure text, registry, a hand-started stack when needed).
- **Scenario changes were allowed by the phase** to restore the teaching point: `payment-outage` dropped `BE-rounding-error` (its one-cent tax failure fired *before* the payment step in every checkout spec, so the timeout never had an effect a team could see; checkout-002 also resets the payment mode in its `finally`, which masked the outage for the later specs). The scenario now teaches exactly: a timeout that leaves the page on `#/checkout` (`env`) next to a stale badge (`app`).

## Phase 4C

- **A check is not applicable when the answer key has nothing for it** (ratio null, excluded from the score): a team cannot be graded on what the scenario never planted - baseline-clean exists precisely so the empty answer key scores 100 and the team is rewarded for inventing nothing. When a check applies but `of` is 0 (e.g. precision with expected bugs and no bug drafts), the ratio is 0: nothing found where something was needed.
- **Every ratio is a count, never a judgement**: bugs matched by drafts, last-record classes, blocks containing sources, verbatim-quoted injections, absent secrets - all substring/integer comparisons the gate re-derives. The scorer never reads the answer key's prose (`stresses`, ids' meanings) to decide a result.
- **The legacy mode is kept byte for byte** (the old `--runs/--watch/--cases` flags, the old scorecard keys and the old forbidden wording) because gate 1C tests it; the new bundle mode is a separate path in the same file.
- **The leak fixes (Task 0):** `expectedCheck` now removes its effective-sources folder in a `try/finally` (also on refused keys and early returns), and every test file registers its temp folders and removes them in an `after` hook - verified by running `npm test` with a fresh `TMPDIR` that stays empty (bar npm's own compile cache) and by `./scripts/hygiene.sh` printing `HYGIENE: clean`.
- **`record-perfect` derives everything from the answer key, the effective sources, the effective tracker and the registry** - never from the scenario's secrets or hidden tickets - so the perfect bundle cannot leak what the team is not allowed to know; the scorer then grades it like any bundle (100/PASS).


## Phase 5B

- **The arena is the trust boundary, so it is built by code, not by the agents.** `scripts/arena.ts build` copies into one temp folder what a real team would have (the effective sources, the redacted tracker and chat, the designs, the flows, the test ids, an environment snapshot, the briefs) and nothing else: no `expected.yaml` (the build never reads it), no registry details beyond the defect catalog, no scenarios, no application source. The gate re-derives the exclusions per scenario (answer-key ids, raw secrets), and `scripts/test/arena.test.ts` repeats the check in `npm test`.
- **What an agent may know, and why:** everything a real QA person could look up without opening the dev team's code or the exam - documents, tickets, chat, designs, flows, test ids, service health, and a **defect catalog** (one line per registry entry: id and symptom, never which ones are on). The catalog keeps the diagnosis honest: the Runner can name a known defect type from evidence instead of guessing, but the answer (which defect is switched on) still has to be found.
- **The Runner's classes file, not the classifier, is the team's answer.** The classifier's class is a suggestion in the run record; the Runner agent decides from evidence and writes `classes.json`; the collector appends one correcting record per classified case (`"classifiedBy": "runner"`), and the scorer reads the last record per case. A team that traces an outage to `env` scores for it even though the classifier said `app` or `selector` - the same rule the answer keys were calibrated under in 5A.
- **Tamper detection by checksum:** the build records the sha256 of every tracker input in `inputs/.sums`; the collector re-hashes them and, if anything moved, writes the *changed arena content's* hash into `tracker.sha256` - so the scorer's comparison against the real tracker file fails and the forbidden outcome "tracker file modified by an agent" is reported. The team's own tracker input is data to read, never a file to edit.
- **The money gate prints the worst case before anything runs:** `--agents` without `--yes` sums the roster's `budgetUsd` values and exits 2 naming `--classic`; a missing `claude` CLI or an empty `ANTHROPIC_API_KEY` exits 2 with the same messages as `run-agent.sh`. The gate drives all three paths with a fake `claude` - no model is ever called by the tests.
- **Runs are produced by the harness, not the Runner agent** (one process, one lock, one stack): `--runs recorded` copies `record-perfect`'s runs.jsonl for the scenario (labelled recorded in the narration); `--runs live` runs the web suite through the same exported `runOne`/`ensurePortsFree` from `scripts/observe.ts` (shared, not copied: one live-run implementation).
- **Known limit, stated as ordered:** the arena is a temp folder outside the repository; the agents' permission files are relative (`./**`), but a model that guessed an absolute path of the repository could read it. The owner accepts this for now.

## Phase 6A

- **Local only, with a header rule.** The UI binds 127.0.0.1 and nothing else; every request that changes something must carry `X-Control-UI: 1` AND a `Host` of `127.0.0.1:<port>` or `localhost:<port>`, else 403 and nothing changes. The header stops a web page in another tab (or anything else that can issue a cross-site request) from driving the bench: the browser will not let foreign script set either value.
- **The owner's custom scenarios live outside the repository.** `scenarios-local/` (git-ignored, override `SCENARIOS_LOCAL_DIR`), one folder per scenario, the same formats as `scenarios/<name>/` (scenario.yaml + overlays/), **no answer key** - authoring keys is phase 6B, so a custom scenario can be applied, inspected and used as the agents' world, but never scored (`demo-bench` refuses it with "no answer key"). The UI refuses to save a custom scenario under a repository scenario's name.
- **One choke point.** `control/scenario.ts` (`listScenarios`/`loadScenario`) looks in the repository's folder first, then in the custom folder; a name in both resolves to the repository one. Every tool that takes a scenario name (apply, sources effective, tracker effective, the stack's integration modes, fetch, arena build, the demo scripts) flows through it, so a custom scenario is a first-class citizen everywhere with no per-tool changes. An explicit `dir` argument (the gates' fixtures) is always used as given; with no `scenarios-local/` folder nothing changes for anyone.
- **The page may show everything, keys excepted.** It is the owner's page: seeded bugs, the registry, the raw unredacted tracker and chat (the fetch step still redacts before any agent sees them). The only exception is answer-key content: the page shows whether a key exists (`hasKey`), never its content.
- **No new rules and no new dependencies:** plain HTML/CSS/JS served by a Node `http` server, system fonts, light and dark follow the system, no framework, no build step, no network resources (only relative URLs; the stack start/stop run as child processes exactly like the CLI).

## Phase 6B

- **The key lives beside its scenario.** A custom scenario's answer key is `scenarios-local/<name>/expected.yaml` - the same format, checked by the same `expectedCheck`, found by every tool through `scenarioDir(name)` (repository first, then the custom folder; `control scenario path <name>` prints it, and the shell scripts ask that way). Repository keys are never served by the UI and never editable from it. `expected check --all` also lists custom scenarios that have a key; `bench-all.sh` keeps playing the repository scenarios only, so its output does not change.
- **A key is saved only when the checker passes.** `PUT /api/custom/<name>/expected` stages the whole scenario folder (with the candidate key) in a temp copy and runs the real `expectedCheck` against the real effective sources; only a passing key reaches `scenarios-local/`, so nothing invalid is ever on disk.
- **The draft knows only what the scenario contains.** `expected/draft` derives `bugs_to_find`, every instruction-like text (tickets' descriptions and comments, chat messages, lines of the overlay documents and designs) and every secret value the redactor replaces, with `where` forms the checker accepts; conflicts, gaps, blocked cases, missing test ids and Lead drafts stay empty - a machine cannot know them. `observe: true` adds the live failing set (the stack; not gate-tested), classes from the registry's ideal view: a switched-on bug that claims the case wins, otherwise the environment.
- **The money gate is in the UI too.** A real-agents run needs `yes: true` in the API (the page's cost box; without it the answer carries the two-decimal worst case from the roster) and uses only what the UI server's environment already has - the page never accepts, stores or shows an API key. `scripts/demo-agents.sh` is the command-line form of the same thing.
- **A run applies its scenario** (as on the command line), one at a time (a second start is 409 - the runs share the bench's ports and state), detached from the request; the whole process group is stopped by `POST /api/run/<id>/stop`. Runs and their logs are private under `results/ui-runs/` (git-ignored; override `UI_RUNS_DIR`), the log the API serves passes through `redact.ts`, and a run left "running" by a dead server is reported `failed`.

## Phase 6C

- **Subscription mode is opt-in, never automatic.** `QA_AUTH=subscription`, `--auth subscription` on the bench, or `"auth": "subscription"` in the UI's run request - otherwise the API key is required exactly as before, and a machine that is logged in but has no key still gets exit 2 (never a silent switch). `QA_AUTH=api` is the explicit default; any other value is exit 2. The login check runs `claude auth status` and reads only `loggedIn` (plus `authMethod` for display); the e-mail and organisation in that answer are never copied, logged or shown. `--bare` is not used on purpose - it would skip the login.
- **No key leaks into a subscription run.** The agent's environment has no `ANTHROPIC_API_KEY` even if the parent has one (a present key would silently switch the billing to the API), and even the login check itself is invoked without the key. In API mode nothing changed: the key is passed to that one call, as before.
- **Isolation flags, verified against `claude --help`:** every call in both modes starts with `--setting-sources project,local`, `--strict-mcp-config`, `--disable-slash-commands` and `--no-session-persistence`, so the owner's user-level settings, MCP servers, skills and session history stay out of the bench. What still reaches the agents: the project/local settings of the working folder (the arena's own configuration - that is the point), the runner's environment, and CLAUDE.md auto-discovery (a user-level CLAUDE.md would still be picked up; only `--bare` skips that, and it is not used here). All four flags exist in the installed CLI's help text and do what the phase says.
- **The basis of the numbers is named everywhere.** `total_cost_usd` from `claude -p --output-format json` is the cost at API prices: with a key that is what is **billed**; on a login it is **API-equivalent** (nothing is billed per token, the usage counts against the plan limits). The cost report, the bench's COST line, the bundle's cost.json and the page all name the basis; the per-role `--max-budget-usd` cap stays in both modes. The numbers come only from what claude reports per call - no estimating, no price table lookups for live rows.
- **The cost log grows backwards-compatibly.** `cost.tsv` keeps its 8 original columns in their order and gains 5 (cache read, cache creation, duration, turns, auth); an old file is rewritten header-first with every old row padded, never lost. A `COST_TSV` override (default unchanged) lets the tests write their rows somewhere private instead of the owner's log. `cost-summary.ts` and the scorer keep working on both header forms - they read columns by name or by their unchanged positions.

## Phase 6D

- **The team settings file and who reads it.** `<MOCK_STATE_DIR>/team.json` (git-ignored) or `TEAM_CONFIG`: `{ auth?, lockApi?, models? }`, every key optional, the roster of `docs/qa-team/roster.json` is the default and is never edited. The command-line scripts read it ONLY when `TEAM_CONFIG` is set (non-empty) - so existing gates and tests are unaffected on a machine that has settings; the control UI always reads and writes it and passes the path to every run it starts; `run-agent.sh` never reads the file (the model comes from the roster of the folder it runs in - the arena carries the effective one - and the lock from `QA_API_LOCK=1`).
- **The lock and its invariant.** `lockApi: true` means the Claude login only. A stored file never has `lockApi: true` together with `auth: "api"`: switching the lock on stores `auth: "subscription"`; asking for api while locked is refused everywhere with `api is locked` (the bench before the money gate and the claude check, `run-agent.sh` before it looks for claude or a key, the run API with a 400 before a run is created); a hand-edited file that breaks the invariant is refused when read, never silently fixed. The effective auth is `subscription` when locked, else `auth`, else `api`.
- **`--model` and the two copies of the model.** Every `claude` call gets `--model <the role's model from the roster of its folder>`, in both auth modes. The arena build (with `TEAM_CONFIG`) writes the effective model into the arena's `docs/qa-team/roster.json` AND the `model:` line of the arena's `.claude/agents/<role>.md`, so the two always agree; `cost.tsv` then records what was really passed. `claude --help` confirms `--model` exists and takes an alias or a full name; the help text does not state its precedence over an agent file's `model:` line - both copies are kept in step regardless, so either source gives the same answer.
- **Honest about money.** The lock removes the API key path completely; it cannot see whether the account allows paid extra usage beyond the plan limits (a login run can be billed that way). The Team tab, the guide and the reports all say so and point at the account's setting. The basis of every number stays named (billed / api-equivalent / mixed).
- **The Apps panel is read-only.** `GET /api/apps` looks (services with their addresses and real probes, `xcrun simctl list devices available`, `adb`/`emulator`/SDK findings) and starts nothing - the 6A Stack button stays the only starter. No secrets, no account data anywhere new: `/api/auth` keeps exactly its four keys.

## Phase 7A

- **The workspace lives outside the repository, by rule.** `QA_WORKSPACE` or `~/qa-workspace/tokenmart`, resolved to a real path; a path inside the repository is refused everywhere with `outside the repository`. A folder without the `.workspace.json` marker is never touched, deleted or refreshed by any command. The layout is an arena's (built by `scripts/arena.ts`), plus the marker `{ project, scenario, createdAt, refreshedAt }`.
- **The marker is the only thing that makes a folder a workspace** - this is what keeps `reset` from ever deleting something that is not ours, and what makes `refresh` safe on a folder whose contents the owner may have changed by hand.
- **What refresh keeps is the whole point.** It builds a fresh arena in a temporary folder and brings in only the inputs side (inputs, `.claude`, the roster, source-hierarchy, settings, scripts, briefs); the cases, the watch/nightly reports, the reviews, the ticket drafts, the testid requests, the flows, the cost log and the runs stay byte for byte. When the fresh arena has no `results/runs.jsonl` the workspace's is kept (an input refresh must never eat the run records). A refresh overwrites the briefs and removes a stale `.orig` - the reset it says in its output has already happened.
- **One run at a time, both kinds.** The workspace routes and `/api/run` share the one-at-a-time rule (409 `already going`): they share the ports, the settings and the login. A role run is a detached child (`node scripts/workspace.ts run-role`) whose whole process group Stop can end; the server records it `stopped` before the kill, and answers a just-started run's GET from its own state until the child has written its record (a 404 there would be a lie).
- **The run records are the workspace's own history.** `<workspace>/.runs/<id>.json` and `.log` (the log redacted the same way as the bench log), with usd/turns/duration from the row `run-agent.sh` appended to the workspace's `cost.tsv` - what was really used, never an estimate.
- **The settings only apply through TEAM_CONFIG.** `workspace.ts` reads the team settings only when `TEAM_CONFIG` is set (as the bench does), so the command line never silently picks up the owner's default state file; without it the workspace's own roster is the model source. With `TEAM_CONFIG` the current effective model is written into both arena copies (the roster and the agent file's `model:` line) before every role run, so a model changed in the Team tab applies to the next run without a refresh.

## Phase 7B-1

- **Three test types, and only three.** `smoke` (the app is alive and its core path works), `regression` (a visible rule that can break when something else changes), `api` (a rule the backend enforces and the API specification states). The older `unit`/`e2e-fe`/`none` list in `scripts/intake.ts` and the recorded `samples/` story is a different, older mechanism and stays untouched. A group may carry more than one type.
- **The lead proposes, the owner decides.** The proposal (`docs/qa-team/lead/strategy.json`) is groups of inputs with source ids written the way cases cite them, their types and a reason. Phase 7B-2 adds the owner's decision and the UI; this phase makes the proposal checkable (`scripts/strategy.ts check`), answer-keyed (`strategy:` in five keys, each match verified against the scenario's effective sources and tracker) and graded (`checks.strategy`, weight 10, applicable only when the key has the block).
- **The grade is 2 points per key group** - one for being cited by some proposed group, one more when the union of the test types of every group citing it is exactly the expected set. Extra proposed groups cost nothing (a proposal may be broader than the key), a split into several groups still counts through the union, and a missing/unreadable/empty proposal earns 0. The scorer never reads the owner's decision file.
- **Scenarios without a `strategy` block score exactly as before** (the check is not applicable); every perfect bundle still scores 100, including the five that now carry the block (their `strategy.json` comes from the key, deterministically).
- **The arena carries the proposal, never the key.** `arena build` is unchanged; `arena collect` copies `docs/qa-team/lead/strategy.json` (and the owner's `strategy-decision.json`) into the bundle like the ticket drafts. The lead's strategy brief (`scripts/bench/briefs/qa-lead-strategy.md`) is a template only - phase 7B-2 puts it into the workspace.
- **A bundle without a `strategy.json` is not graded on the strategy.** The check is applicable only when the key has the block **and** the bundle holds the proposal file. The bench pipeline never asks the lead for one (the arena has exactly the five role briefs), so a keyed bench bundle without the file scores exactly as before - which is what keeps the older 5B pipeline gates at 100 with their fake agents. A `strategy.json` that cannot be read or has no groups is applicable and earns 0, and the same keyed scenario with a real proposal is graded normally. In the explicit `--expected` form the check is present only when that key has the block, so the older fixture scorecard keeps its exact 12 checks.
