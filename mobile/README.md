# TokenMart mobile (Expo / React Native)

The TokenMart app for iOS and Android, one codebase. It behaves like the web
app: the same screens, texts, numbers and test ids (`testID` instead of
`data-testid`). The shared logic files (`src/api.ts`, `src/format.ts`,
`src/flags.ts`) are byte-identical copies of `web/src/`.

## Install and check

```bash
cd mobile
npm install
npm run typecheck
```

## Run the services and the app

The app talks to the backend of the mock project. Start the whole service
stack first (backend, payment, sellers, shipping, web preview):

```bash
node control/cli.ts stack start      # from the repository root
```

- iOS simulator: `cd mobile && npx expo run:ios`
- Android emulator: `cd mobile && npx expo run:android` (start the emulator
  first; the emulator reaches the host as `10.0.2.2`, the app picks that
  address by platform - see `src/config.ts`)
- Override the address with `EXPO_PUBLIC_API_URL` and the build id with
  `EXPO_PUBLIC_BUILD_ID`.

Before any test you can also open the apps yourself: the stack command, the
web site's address and sign-in code, the iOS simulator steps and the Android
emulator steps (with what must be installed first) are in the owner's guide,
"Opening the apps yourself" (`docs/mock-project-guide.md`), and in the
**Apps** tab of the control page.

The token lives in memory only: after an app restart the user signs in again
(e-mail + the new code from the test mailbox; the **Apps** tab has the link).

## Run a flow with Maestro

```bash
node runner/src/cli.ts list --surface ios
node runner/src/cli.ts lint --surface ios
node runner/src/cli.ts run --surface ios --mode live --suite regression --env local
# one device at a time: the run lock is shared with the web runner
IOS_UDID=<simulator id> node runner/src/cli.ts run --surface ios --mode live --flow cart-002
ANDROID_SERIAL=<emulator id> node runner/src/cli.ts run --surface android --mode live --flow cart-002
```

Recorded mode replays a recording file without a device:
`--mode recorded --recording <file>`. A failing flow is a result, not a runner
error.

## Test id convention

Every interactive element has a kebab-case `testID` as its **first** prop
(`testID="pay-button"`, dynamic: `testID={\`cart-line-remove-${id}\`}`). The web
picks become chips (`category-chip-all`, `category-chip-<id>`) and a switch
(`in-stock-switch`); the payment select becomes `payment-method-card`. The
lint checks that every `id:` selector in a flow exists as a `testID` here.

## The six flows (e2e/mobile/)

| case | what it checks |
|---|---|
| `signin-001` | wrong code refused, right code signs in |
| `catalog-001` | search, category chips, pagination |
| `cart-001` | quantity 2, badge count, remove the line |
| `cart-002` | totals, SAVE10, expired OLD20 |
| `checkout-001` | pay, order paid, webhook-confirmed paid amount |
| `checkout-002` | declined payment stays on the checkout, mode reset in a final step |

Subflows live in `e2e/mobile/subflows/` (`sign-in.yaml`, `add-lamp.yaml`),
the payment-mode script in `e2e/mobile/scripts/set-payment-mode.js`.

## Bug flags and platform guards (phase 3D)

Eight seeded bugs live behind backend flags (`MOB-*` in `bugs/registry.yaml`);
with every flag off (the default, and `scenarios/mobile-clean`) the app is the
correct baseline. Four appear on both platforms, two on iOS only, two on
Android only - the platform-only ones carry a `Platform.OS === 'ios'` or
`Platform.OS === 'android'` guard next to their flag check, so a flag can be
switched on for both platforms while only the named one misbehaves. Switch them
in a scenario (`surfaces.mobile.bugs`, `surfaces.ios.bugs`,
`surfaces.android.bugs`, see `scenarios/mobile-bugs-all`) or at runtime with
`POST /admin/flags` on the backend; the app reads the flags at start. The
flows that catch them are listed in `bugs/README.md`.
