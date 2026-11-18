# Phase 2B: Playwright, the service stack, web specs, runner support for the web surface

**Goal:** the team's runner can run browser tests against the web app: `node runner/src/cli.ts run --surface web ...`. For that you build (1) a command that starts and stops the whole service stack, (2) six Playwright specs with headers, (3) runner support: lint, list, live run, recorded replay, saving a recording.
**Read first:** README rules, brief sections 4, 7, 9. Phases 0 to 2A must be done. The web app must work (walk through it once in your browser tool if you have one).
**Done when:** `./gates/run.sh 2b` prints `GATE PASSED: phase 2b`, and gates 2a, 1c, 1b, 1a, 0 still pass.

**New dependency allowed in this phase:** `@playwright/test` as a **devDependency at the repository root**, plus the Chromium browser (`npx playwright install chromium`, about 150 MB). Nothing else.
This gate opens a real browser, so it takes a few minutes. That is normal.

## Task 0: make the Order page wait for the webhook (web app change)
`paidCents` is filled by the payment webhook, which can arrive a moment **after** the Order page loaded. A browser test would be flaky. Change `web/src/screens/Order.tsx`: after loading the order, if `paidCents < totalCents` re-fetch it every **500 ms**, at most **20 times**, until `paidCents >= totalCents`. Keep all test ids and texts as they are. Add a unit-style test only if it is easy; otherwise explain in the report how you checked it. Check: `cd web && npm run typecheck` and `./gates/run.sh 2a`.

## Task 1: install Playwright
```bash
npm install --save-dev @playwright/test        # in the repository root
npx playwright install chromium
```
Add a line to `docs/mock-project-decisions.md` (heading `Phase 2B`): Playwright for web, why (brief section 4), and that browsers are downloaded once.

## Task 2: small runner changes (needed by everything below)
- **Environment variables.** `MOCK_RESULTS_DIR` (default `results`) replaces the fixed results folder: `runs.jsonl` and `artifacts/` go there. `MOCK_LOCK_FILE` (default `docs/qa-team/run.lock`) replaces the fixed lock file path. Both are read when the program starts. Resolve relative values from the repository root.
- **Run records get two new fields:** `surface` (`"web"` or `"mobile"`; Maestro runs keep working and get `"mobile"`) and `build` (a string from the environment variable `BUILD_ID`, default `"dev"`).
- Check: `npm test` and `./scripts/demo.sh` still pass (the old Maestro story must not change). Look at `runner/src/lib.ts`, `run.ts`, `lock.ts`.

## Task 3: failure classes for Playwright (`runner/src/classify.ts`)
Add rules, **in this order**, before the existing rules that could match first (put the new ones at the top of the function; keep every old rule working):
1. `driver`: the text contains `browserType.launch` or `Executable doesn't exist` or `playwright driver failed`.
2. `env`: contains `net::ERR_CONNECTION_REFUSED` or `net::ERR_NAME_NOT_RESOLVED` (the old `ECONNREFUSED` rule stays).
3. `selector`: contains `element(s) not found`, or matches `locator\.\w+: Test timeout` (a click, fill or similar waited for an element that never appeared).
4. `app`: contains both `Expected` and `Received` (an assertion on a value that was wrong).
Everything else falls through to the existing rules.
Add at least **6 tests** to `runner/test/classify.test.ts` (the four examples are in `gates/phase-2b.test.ts`; read it). Check: `npm test`.

## Task 4: the service stack (`control/stack.ts`, wired into `control/cli.ts`)
New commands of `node control/cli.ts`:

| Command | Behaviour |
|---|---|
| `stack start` | If a stack is already running (a `stack.json` exists and its processes answer): print `stack already up` and exit 0. Otherwise: (1) build the web app with `VITE_API_URL=http://127.0.0.1:<BE_PORT>` (`npm run build` inside `web/`), (2) start the **backend**, the **payment service** and the **web preview** (`vite preview --port <WEB_PORT> --strictPort --host 127.0.0.1`) as **detached** child processes, (3) wait until all three answer (backend and payment `GET /health`, web `GET /`; give up after 90 s), (4) write `$MOCK_STATE_DIR/stack.json` and print `stack up: be=<port> payment=<port> web=<port>`. On failure: stop what was started, print the last 20 lines of each log to stderr, exit 1. |
| `stack status` | print JSON: `{ "running": true, "ports": { "be": 4010, "payment": 4021, "web": 5173 }, "pids": { ... } }`; `running` is `false` (and the other keys may be empty) if nothing runs. Exit 0. |
| `stack stop` | kill the processes from `stack.json` (SIGTERM, then SIGKILL after 3 s), delete `stack.json`. Exit 0 even if nothing was running. |

- Ports: `BE_PORT` (default 4010), `PAYMENT_PORT` (default 4021), `WEB_PORT` (default 5173).
- The backend gets `PORT`, `BE_DB=$MOCK_STATE_DIR/be.sqlite`, `PAYMENT_URL=http://127.0.0.1:<PAYMENT_PORT>`; the payment service gets `PORT` and `PAYMENT_WEBHOOK_URL=http://127.0.0.1:<BE_PORT>/webhooks/payment`. Every child inherits the parent's environment (so an applied scenario, `MOCK_STATE_DIR`, `SCENARIOS_DIR` reach the backend).
- Logs: `$MOCK_STATE_DIR/logs/be.log`, `payment.log`, `web.log`.
- Spawn with `{ detached: true, stdio: ['ignore', logFd, logFd] }` and call `child.unref()`, so `stack start` can exit while the services keep running.
Check by hand: `BE_PORT=4310 PAYMENT_PORT=4311 WEB_PORT=4312 node control/cli.ts stack start`, then open the web URL, then `stack stop`. Add at least **4 tests** in `control/test/stack.test.ts` (status of a stopped stack, stop of a stopped stack, start/stop round trip on free ports, double start).

## Task 5: the Playwright setup (`e2e/web/`)
Create:
- `e2e/web/playwright.config.ts`: `testDir: '.'`, `testMatch: '**/*.spec.ts'`, `workers: 1`, `retries: 0`, `timeout: 20000`, `expect: { timeout: 5000 }`, `use: { baseURL: WEB_URL, headless: true, screenshot: 'only-on-failure' }`, `outputDir` from the environment variable `PW_OUTPUT_DIR` (default `.mock-state/playwright-output`). It reads `WEB_URL` from `support.ts`.
- `e2e/web/support.ts` (exact exports):
```ts
export const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:5173';
export const API_URL = process.env.API_URL ?? 'http://127.0.0.1:4010';
export const PAYMENT_URL = process.env.PAYMENT_URL ?? 'http://127.0.0.1:4021';
export function uniqueEmail(prefix = 'user'): string          // `${prefix}-${Date.now()}-${random}@example.test`
export async function signIn(page: Page, email: string): Promise<void>   // through the UI, see below
export async function addToCartViaUi(page: Page, productId: string, qty: number): Promise<void>
export async function setPaymentMode(mode: string): Promise<void>        // POST `${PAYMENT_URL}/admin/mode`
```
`signIn`: go to `/#/signin`, fill `email-input`, click `send-code-button`, fill `code-input` with `123456`, click `verify-code-button`, then `await expect(page.getByTestId('signed-in-email-text')).toHaveText(email)`.
`addToCartViaUi`: go to `/#/product/<productId>`, fill `quantity-input` with the quantity, click `add-to-cart-button`, expect the URL to end with `#/cart`.
- **Rules for specs (the lint checks them):** use `page.getByTestId('...')` for every element; **no** `test.skip`, `test.fixme`, `.only`, `page.waitForTimeout`, `page.pause`; wait with assertions (`expect(...).toHaveText(...)`), never with sleeps. **Never call `/admin/reset`** and never set backend flags (that is the scenario's job). Each spec uses its own `uniqueEmail()` so specs do not disturb each other. A spec that changes the payment mode must set it back in `test.afterEach` (or `finally`).

## Task 6: the six specs (`e2e/web/*.spec.ts`)
Every spec file starts with this **header** (four comment lines, first thing in the file):
```ts
// case: cart-002
// tickets: [TM-103]
// name: Cart totals, campaign code and expired code
// tags: [regression]
```
Case id pattern `^[a-z]+-\d{3}$`. Tickets: pick real keys from `mock-tools/tracker/project.yaml` whose summary matches. **Tags: only `regression`** (smoke and critical need the owner's approval in `e2e/smoke-allowlist.json`). File name `<case-id>-<slug>.spec.ts`, for example `cart-002-totals-and-campaign.spec.ts`. These six, with exactly these case ids:

| Case | What the spec does (texts and numbers are exact) |
|---|---|
| `signin-001` | sign in with a new e-mail and code `123456`: `signed-in-email-text` shows the e-mail. Then, with another new e-mail, a **wrong** code `000000` shows `signin-error-text` with "Invalid code". |
| `catalog-001` | open `/`. Type `lamp` in `search-input`: `product-card-p-1003` is visible. Clear the search, choose `outdoor` in `category-select`: `product-card-p-1001` is visible and `product-card-p-1003` is not. Clear the category; click `page-next-button`: `page-indicator-text` contains "Page 2 of". |
| `cart-001` | sign in, `addToCartViaUi(page, 'p-1003', 2)`: `cart-badge` shows `2`. Remove the line (`cart-line-remove-p-1003`): `cart-empty-text` shows "Your cart is empty" and `cart-badge` shows `0`. |
| `cart-002` | sign in, add one Desk Lamp (`p-1003`). The cart shows `cart-subtotal-text` "Subtotal USD 10.00", `cart-tax-text` **"Tax USD 0.83"**, `cart-total-text` "Total USD 10.83". Apply `SAVE10`: "Discount USD 1.00", "Tax USD 0.74", "Total USD 9.74". Apply `OLD20`: `campaign-error-text` shows "This campaign has expired". |
| `checkout-001` | sign in, add one Desk Lamp, go to checkout (`go-to-checkout-button`), `checkout-total-text` "Total USD 10.83", click `pay-button`: the URL contains `#/order/`; `order-status-text` "Status: paid", `order-total-text` "Total USD 10.83", `order-paid-text` "Paid USD 10.83". |
| `checkout-002` | `setPaymentMode('decline')`, sign in, add one Desk Lamp, checkout, click `pay-button`: `checkout-error-text` shows "Payment declined" and the URL still contains `#/checkout`. Reset the payment mode to `none` afterwards. |

Use `toHaveText`/`toContainText`/`toBeVisible`/`not.toBeVisible`/`toHaveURL` assertions. Check each spec on its own against a running stack:
```bash
node control/cli.ts stack start
WEB_URL=http://127.0.0.1:5173 API_URL=http://127.0.0.1:4010 PAYMENT_URL=http://127.0.0.1:4021 npx playwright test e2e/web/cart-002-totals-and-campaign.spec.ts --config e2e/web/playwright.config.ts
node control/cli.ts stack stop
```

## Task 7: runner support for the web surface
Environment variable `E2E_WEB_DIR` (default `e2e/web`) is the folder with the specs, for lint, list and run.

**Spec header parsing:** the first four lines `// case:`, `// tickets: [..]`, `// name:`, `// tags: [..]`. Build objects like the existing `Flow` type (`file`, `caseId`, `tickets`, `name`, `tags`), plus `framework: 'playwright'`. Keep the Maestro loader (`loadFlows`) unchanged; add `loadWebFlows()` and a way to pick suites for the web surface (same suite rules: tags from `e2e/e2e.config.json`).

**`lint --surface web`:** for every `*.spec.ts` in `E2E_WEB_DIR` (not `support.ts`, not the config):
1. header present and valid: case id pattern, tickets like `TM-<n>`, a name, tags (only allowed tags; `smoke` and `critical` only if the case is listed in `e2e/smoke-allowlist.json`); the file name starts with the case id; case ids are unique. Error text contains `header` and the missing key.
2. every `getByTestId('x')` argument exists in `web/src` as a `data-testid` (the dynamic ones, written in a template string with `${...}`, match the dynamic prefixes). Error: `selector "<x>" is not a data-testid in web/src`.
3. forbidden words: `test.skip`, `test.fixme`, `.only(`, `waitForTimeout`, `page.pause`. Error text contains the word, for example `test.skip hides a failure` and `waitForTimeout hides flakiness`.
Print every problem to stderr, one per line, as `<file>: <message>`. Last line on stdout: `lint: <n> specs, <m> web test ids checked, <k> errors`. Exit 1 if there is any error.

**`list --surface web`:** one line per spec: `<caseId> <tags> <tickets> <name>`.

**`run --surface web`:** same options as the Maestro run (`--suite` or `--flow`, `--env`, `--role`, `--label`, `--platform`, `--mode`, `--recording`) plus `--save-recording <file>`. Default platform `web-chromium`.
- Always take the run lock first (same lock as Maestro: the browser and the devices share one machine).
- **live:** for each spec run `npx playwright test <spec file> --config <E2E_WEB_DIR>/playwright.config.ts --reporter=json` with the environment `WEB_URL=http://127.0.0.1:$WEB_PORT`, `API_URL=http://127.0.0.1:$BE_PORT`, `PAYMENT_URL=http://127.0.0.1:$PAYMENT_PORT` (ports from `BE_PORT`, `PAYMENT_PORT`, `WEB_PORT`, with the defaults of Task 4) and `PLAYWRIGHT_JSON_OUTPUT_NAME=<a temp file>`. Read that JSON file: `suites[].specs[].tests[].results[0]` gives `status` (`passed` means ok) and `duration` and, on failure, `error.message` (remove ANSI colour codes). If the JSON file does not exist, the result is a failure with the error `playwright driver failed: <last 300 characters of stderr>`. Classify failures with `classify()`.
- **recorded:** like the Maestro recorded mode: read `--recording`, one entry per case.
- **records:** the same `RunRecord` as before, with `surface: 'web'`, `platform`, `mode`, `env`, `build`. Write `results/artifacts/<runId>/playwright.log` (error text) and put its path in `logPath`.
- **`--save-recording <file>`:** after a live run, write `{ "startedAt": ..., "platform": "web-chromium", "flows": { "<caseId>": { "ok": true, "durationMs": 1234, "error": "..." } } }` (omit `error` when ok). That file must work as the input of a recorded run.
- A failing spec is a **result**, not a runner error: exit code 0 (as for Maestro).
- If `--surface` is missing, behave exactly as before (Maestro).

Add at least **6 tests** in `runner/test/web.test.ts` (header parsing, each lint rule, list output, recorded replay). Use small temp folders for fixtures.

## Task 8: docs
`e2e/web/README.md` (10 to 20 lines): what the specs are, how to run the stack and one spec, the header format, the rules from Task 5. Add the commands to `docs/mock-project-decisions.md` under `Phase 2B` (what you decided and why).

## Task 9: run everything
```bash
./gates/run.sh 2b        # a few minutes; opens a browser
./gates/run.sh 2a
./gates/run.sh 1c
./gates/run.sh 1b
./gates/run.sh 1a
./gates/run.sh 0
npm test
./scripts/privacy-check.sh
```
Fix the first failing test, run again. If Chromium cannot start, run `npx playwright install chromium`.

## Do not
- Do not change the Maestro behaviour (no `--surface` means Maestro, as today).
- Do not call `/admin/reset` or set backend flags from a spec.
- Do not add sleeps or retries to hide flaky behaviour. If a spec is flaky, find out why and fix the cause.
- Do not tag any spec `smoke` or `critical`.
- Do not edit `gates/` or `.claude/`.

Write the report in the format from the README. Say in the report which parts you saw in a real browser and which you only checked by tests.
