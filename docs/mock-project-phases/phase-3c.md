# Phase 3C: the mobile app (Expo / React Native), its Maestro flows, runner support for ios and android

**Goal:** the TokenMart app for iOS and Android as **one** Expo codebase in `mobile/`, behaving exactly like the web app (same screens, same texts, same rules), plus six Maestro flows and runner support for two new surfaces, `ios` and `android`. The baseline must be correct: **no seeded bugs in this phase** (phase 3D adds them).
**Read first:** README rules, brief sections 4 and 7. Phases 0 to 3B must be done. Read these first, you will port them: `web/src/App.tsx`, `web/src/screens/*.tsx`, `web/src/api.ts`, `format.ts`, `flags.ts`, `web/src/main.tsx`, `e2e/web/*.spec.ts`, `runner/src/webrun.ts`, `runner/src/weblint.ts`, `runner/src/webflows.ts`.
**Done when:** `./gates/run.sh 3c` prints `GATE PASSED: phase 3c`, and gates 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 still pass.
**Allowed dependencies, inside `mobile/` only:** exactly what the old `app/package.json` uses (`expo`, `expo-status-bar`, `react`, `react-native`, `typescript`, `@types/react`). No navigation library, no storage library, no UI kit. Run `npm install` inside `mobile/`.
**Not in this phase:** a simulator build. The gate only type-checks and bundles the JavaScript. The owner runs the simulator checks afterwards. You may try the app on an iOS simulator if you want (`cd mobile && npx expo run:ios`), but it is not required and you must not spend long on it.
The old `app/` (the first demo app) stays untouched: the old demo still uses it.

## Files
```
mobile/package.json      scripts: start, ios, android, typecheck (typecheck = tsc --noEmit)
mobile/app.json          name TokenMart, slug tokenmart, version 0.1.0, ios.bundleIdentifier and android.package = com.example.tokenmart
mobile/tsconfig.json     like app/tsconfig.json; "allowImportingTsExtensions": true and "noEmit": true if the shared files need them
mobile/App.tsx           entry: loads flags, creates the API client, state router, header/tab bar
mobile/src/api.ts        EXACT COPY of web/src/api.ts
mobile/src/format.ts     EXACT COPY of web/src/format.ts
mobile/src/flags.ts      EXACT COPY of web/src/flags.ts
mobile/src/config.ts     API address and build id
mobile/src/screens/*.tsx SignIn, Home, Product, Cart, Checkout, Order
mobile/README.md         how to run the app and the flows (simulator, Maestro)
```
The three shared files are **copied with `cp`** from `web/src/` and must stay **byte-identical** (the gate compares them). Do not edit them. If you think one needs a change, write it in `docs/mock-project-questions.md`.

## `mobile/src/config.ts`
- `export const API_URL: string`: `process.env.EXPO_PUBLIC_API_URL` if set, otherwise `http://127.0.0.1:4010` on iOS and `http://10.0.2.2:4010` on Android (use `Platform.OS`). This is the **only** place with an address.
- `export const BUILD_ID: string`: `process.env.EXPO_PUBLIC_BUILD_ID ?? 'dev'`.

## `mobile/App.tsx`
- On start: `loadFlags(api)` (from `src/flags.ts`) once, then render. The flags are passed down to the screens as a prop, like in the web app. No flag is used yet.
- **State router, no library:** a `screen` state like `{ name: 'home' } | { name: 'product', id } | { name: 'cart' } | { name: 'checkout' } | { name: 'order', id } | { name: 'signin' }`. A header at the top and a tab bar are always shown.
- The token lives **in memory** (no storage library): after an app restart the user signs in again.
- A request that fails with 401 sends the user to the sign-in screen.
- The filter state of the Home screen is kept in `App` (so it survives navigation), exactly like the web baseline.

## The screens: port the web behaviour, with these mappings
Port each web screen **exactly** (texts, rules, numbers). Remove every seeded-bug branch and every `isFlagOn` guard from the web code you read (you port the baseline). Mappings from web to React Native:
| Web | Mobile |
|---|---|
| `data-testid="x"` | `testID="x"` |
| `<button>`, `<a>` | `<TouchableOpacity testID=...>` with a `<Text>` inside |
| `<input>` | `<TextInput testID=... />` |
| `<select data-testid="category-select">` | a row of chips: `category-chip-all` ("All categories") and one `category-chip-<id>` per category (`<TouchableOpacity>`). The chosen chip is shown bold. |
| `<input type="checkbox" in-stock-checkbox>` | `<Switch testID="in-stock-switch" />` with the label "In stock only" |
| `<select data-testid="payment-method-select">` | one `<TouchableOpacity testID="payment-method-card">` with the text "Card" (always selected) |
| text `<p data-testid=...>` | `<Text testID=...>` |
Every text must be **identical** to the web text (for example "Subtotal USD 10.00", "Payment declined", "Sold by TokenMart", "Tracking: not available", "Page 1 of 4"). The Order screen polls like the web one (every 500 ms, at most 20 times until `paidCents >= totalCents`). Quantity validation, the campaign error clearing, the pay-button guard, `list-empty-text`, the seller line and the tracking line are all part of the baseline, as in web.
Where the web has two elements with the same id on different screens (the header is on every screen), the mobile header has the same ids: `nav-home-link`, `nav-cart-link` with `cart-badge` inside, `nav-signin-link` (signed out) or `signed-in-email-text` (signed in), `build-id-text`.
Dynamic ids in the exact form `testID={\`product-card-${id}\`}` (a template literal in braces), for `category-chip-`, `product-card-`, `cart-line-`, `cart-line-qty-`, `cart-line-remove-`.
**Rule for every `<TouchableOpacity>`, `<Pressable>`, `<TextInput>`, `<Switch>`:** `testID` is the **first prop**. Kebab-case.
The full list of required ids is in `gates/phase-3c.test.ts`; read it.

## Runner: surfaces `ios` and `android` (Maestro)
The old `--surface mobile` (or no `--surface`) keeps working exactly as before for the old demo (flows in `e2e/flows`, app testIDs from `app/`). The new surfaces use **`e2e/mobile/`** (environment variable `E2E_MOBILE_DIR`, default `e2e/mobile`) and the testIDs found in `mobile/`.
- **Flow files** use the same header as the old Maestro flows (read `e2e/flows` samples in `samples/automation-engineer/flows/`): comment lines `# case: ...` and `# tickets: [...]`, then `appId`, `name`, `tags`, `---`. `appId: com.example.tokenmart`. Subflows go in `e2e/mobile/subflows/` (not counted as cases). Reuse `parseFlow` from `runner/src/lib.ts`.
- **`lint --surface ios|android`:** the same rules as the existing Maestro lint (header, allowed tags, `smoke`/`critical` only if listed in `e2e/smoke-allowlist.json`, no `optional: true`, no `retryTapIfNoChange`, no skip, unique case ids, file name starts with the case id), but every `id:` selector must exist as a `testID` in `mobile/` (scan `mobile/App.tsx` and `mobile/src`, the same way the old lint scans `app/`; do not scan `node_modules`). Problems go to stderr as `<file>: <message>`; the selector message is `selector id "<x>" is not a testID in the app`. Last stdout line: `lint: <n> flows, <m> testIDs checked, <k> errors`. Exit 1 on any error.
- **`list --surface ios|android`:** one line per flow, like the others.
- **`run --surface ios|android`:** same options as the other surfaces (`--suite` or `--flow`, `--mode live|recorded`, `--recording`, `--save-recording`, `--env`, `--role`, `--label`, `--platform`). The default `--platform` is the surface name (`ios` or `android`). Records get `surface: 'ios'` (or `'android'`) and `platform`. It takes the run lock. A recorded run needs an entry for **every** selected case, otherwise exit 2. A failing flow is a result (exit 0).
  **live:** for each flow run `maestro test <file> -e EMAIL=<unique e-mail> -e API_URL=... -e PAYMENT_URL=...` (add `--device <id>` when the environment variable `IOS_UDID` (ios) or `ANDROID_SERIAL` (android) is set), in the flow's folder; read the exit code and the output; take the first line with `fail|error|not found|assert` (case-insensitive) as the error; classify failures with `classify()`. If `maestro` cannot be started, the error is `maestro driver did not start: <message>` (the classifier turns it into `driver`). The unique e-mail is `mobile-<timestamp>-<random>@example.test`; the flows use `${EMAIL}`.
- Put the new code in new files (`runner/src/mobilerun.ts`, ...) and keep `run.ts`/`cli.ts` changes small.
Own tests: at least **6** in `runner/test/mobile.test.ts` (header parsing, lint rules, list, recorded replay, missing recording entry).

## The six Maestro flows (`e2e/mobile/<area>/<case>-<slug>.yaml`)
Same case ids and tickets as the web specs (copy the `TM-` tickets from `e2e/web/<case>*.spec.ts`), tag `regression` only. Start each flow with `- launchApp: { clearState: true }`. Use only `id:` selectors (never text selectors for elements that have an id). Subflows: `e2e/mobile/subflows/sign-in.yaml` (sign in with `${EMAIL}` and code `123456`, then wait for `signed-in-email-text`) and `add-lamp.yaml` (open product `p-1003` through the list: search `lamp`, tap `product-card-p-1003`, tap `add-to-cart-button`).
| Case | Steps (texts exact) |
|---|---|
| `signin-001` | tap `nav-signin-link`; email `${EMAIL}`; `send-code-button`; code `000000`; `verify-code-button`: `signin-error-text` shows "Invalid code". Erase the code, enter `123456`, verify: `signed-in-email-text` shows `${EMAIL}`. |
| `catalog-001` | search `lamp` in `search-input`: `product-card-p-1003` visible. Erase the search; tap `category-chip-outdoor`: `product-card-p-1001` visible, `product-card-p-1003` not visible. Tap `category-chip-all`, tap `page-next-button`: `page-indicator-text` contains "Page 2 of". |
| `cart-001` | sign in, add one Desk Lamp, set the quantity first to 2 (`quantity-input`) so `cart-badge` shows `2`. Remove the line (`cart-line-remove-p-1003`): `cart-empty-text` "Your cart is empty" and `cart-badge` `0`. |
| `cart-002` | sign in, add one Desk Lamp: "Subtotal USD 10.00", "Tax USD 0.83", "Total USD 10.83". Apply `SAVE10`: "Discount USD 1.00", "Tax USD 0.74", "Total USD 9.74". Apply `OLD20`: `campaign-error-text` "This campaign has expired". |
| `checkout-001` | sign in, add one Desk Lamp, `go-to-checkout-button`, `checkout-total-text` "Total USD 10.83", `pay-button`: wait for `order-status-text` "Status: paid"; `order-total-text` "Total USD 10.83"; wait for `order-paid-text` "Paid USD 10.83" (use `extendedWaitUntil` with a timeout of 10000 ms: the webhook can be late). |
| `checkout-002` | set the payment mode to `decline` with a script (below), sign in, add one Desk Lamp, checkout, `pay-button`: `checkout-error-text` "Payment declined", and `pay-button` is still visible. Set the mode back to `none` with the script in a final step. |
Payment mode script: `e2e/mobile/scripts/set-payment-mode.js` using Maestro's `http.post` (it exists inside `runScript`): `http.post(PAYMENT_URL + '/admin/mode', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: MODE }) })`; pass `PAYMENT_URL` and `MODE` as `env:` of the `runScript` step. (Maestro's JavaScript is not Node: no `fetch`, no `require`.)
Check with `node runner/src/cli.ts lint --surface ios` and `list`. You cannot run these live in the gate; if you try a flow on a simulator, say so in the report.

## Docs
`mobile/README.md` (20 to 40 lines): how to install and type-check, how to start the stack (`node control/cli.ts stack start`), how to build and run on an iOS simulator (`npx expo run:ios`) and on an Android emulator (`npx expo run:android`; the emulator reaches the host as `10.0.2.2`), how to run a flow with Maestro, the test id convention, the six flows. Add a heading `Phase 3C` to `docs/mock-project-decisions.md` (what you decided and why: copies of the shared files, in-memory token, chips instead of a picker, the new surfaces and their folder). Update `bugs/README.md` with one line saying mobile bugs come in phase 3D.

## Tasks (in order, small check after each)
1. `mobile/` skeleton + `npm install` + `npm run typecheck` on a placeholder `App.tsx`.
2. Copy the three shared files; `config.ts`.
3. `App.tsx`, then the screens one at a time (Sign in, Home, Product, Cart, Checkout, Order); `npm run typecheck` after each.
4. `npx expo export --platform ios --output-dir /tmp/x` and the same for `android` (the gate runs these).
5. Runner surfaces, lint, list, run (recorded first, then live code), own tests.
6. The six flows + subflows + script. Lint them.
7. Docs.
8. `./gates/run.sh 3c`, then every earlier gate in order (`3b` ... `0`), `npm test`, `./scripts/privacy-check.sh`.

## Do not
- Do not add seeded bugs or `isFlagOn` guards to the mobile screens.
- Do not edit the three shared files after copying them.
- Do not change the behaviour of the old `--surface mobile` or of `app/`.
- Do not add libraries.
- Do not edit `gates/` or `.claude/`.

Write the report in the format from the README. Say honestly what you only checked by tests and not on a simulator.
