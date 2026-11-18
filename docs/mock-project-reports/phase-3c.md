# PHASE 3C REPORT

Built:
  mobile/ (Expo / React Native)      - the TokenMart app for iOS and Android as one codebase, the mobile twin of
                                       the web app (same screens, texts, numbers, rules; NO seeded bugs - the
                                       baseline only). package.json (deps exactly the old app's list),
                                       app.json (TokenMart / com.example.tokenmart), tsconfig, README (40 lines)
  mobile/src/api.ts, format.ts, flags.ts - byte-identical copies of web/src (cp, verified with cmp)
  mobile/src/config.ts              - the ONLY place with an address: EXPO_PUBLIC_API_URL or 127.0.0.1:4010 (iOS) /
                                       10.0.2.2:4010 (Android) by Platform.OS; EXPO_PUBLIC_BUILD_ID ?? 'dev'
  mobile/src/screens/*.tsx          - SignIn, Home (chips + switch), Product, Cart, Checkout, Order; testID first
                                       prop on every interactive element, kebab-case, dynamic ids as template
                                       literals (category-chip-, product-card-, cart-line-, cart-line-qty-,
                                       cart-line-remove-); the Order screen polls like web (500 ms, max 20)
  mobile/App.tsx                    - flags loaded once at start, api client in memory (token in memory only),
                                       state router (no library), header + tab bar always shown, filters in App,
                                       401 -> sign-in screen
  mobile/metro.config.js            - committed workaround for an upstream Expo quirk (see below)
  runner/src/mobileflows.ts         - E2E_MOBILE_DIR (default e2e/mobile), parseFlow reuse, subflows not cases,
                                       suite selection from e2e.config.json
  runner/src/mobilelint.ts          - the old Maestro lint rules, but every id: selector must exist as a testID
                                       in mobile/ (App.tsx + src, never node_modules); subflows' selectors checked
  runner/src/mobilerun.ts           - run --surface ios|android: recorded replay (missing entry -> exit 2),
                                       live = maestro test <file> -e EMAIL=<unique> -e API_URL -e PAYMENT_URL
                                       (+ --device from IOS_UDID/ANDROID_SERIAL), first fail/error/not found/
                                       assert line as the error, maestro-not-starting -> driver class, lock first,
                                       --save-recording; records get surface ios|android + platform
  runner/src/cli.ts                 - small dispatch additions for the two new surfaces (old --surface mobile
                                       and no-surface behaviour untouched)
  e2e/mobile/                        - six flows (signin-001, catalog-001, cart-001, cart-002, checkout-001,
                                       checkout-002) with the same case ids and TM tickets as the web specs,
                                       appId com.example.tokenmart, launchApp clearState first, id: selectors
                                       only; subflows sign-in.yaml + add-lamp.yaml; scripts/set-payment-mode.js
                                       (Maestro JS http.post, mode reset to none in checkout-002's final step)
  runner/test/mobile.test.ts        - 8 tests: header parsing, lint rules, dynamic id matching, list, recorded
                                       replay for both surfaces, missing recording entry, lock refusal, old
                                       surfaces untouched

Commands run (results):
  Task 1: skeleton + npm install + typecheck      -> clean
  Task 2: cp the three shared files + cmp        -> "byte-identical copies OK"
  Task 3: six screens one at a time (typecheck after each), then App.tsx
          (typecheck)                            -> all clean. Note: the screens were built before App.tsx so
                                                   every intermediate typecheck stays green; App.tsx wires them.
  Task 4: expo export ios + android             -> FAILED first: "The required package expo-asset cannot be
                                                   found". Reproduced against the OFFICIAL Expo SDK 52 blank
                                                   template (same dependency set) in /tmp: it fails there too -
                                                   npm (10 and 11, clean installs) nests expo-asset under
                                                   node_modules/expo where @expo/metro-config cannot resolve
                                                   it. Fix without adding any dependency: committed
                                                   mobile/metro.config.js hoists a symlink to the copy expo
                                                   already ships before the default config resolves the asset
                                                   plugin. (First attempt had a bug of my own: the symlink
                                                   landed in the CWD because fs.symlinkSync's second argument
                                                   is the link path; fixed to the absolute node_modules path.)
                                                   -> ios exit 0, android exit 0
  Task 5: lint/list/recorded by hand              -> "lint: 6 flows, 55 testIDs checked, 0 errors" (ios and
                                                   android); list prints the six cases; recorded runs with the
                                                   gate's recording: 6 records each surface, cart-002 correctly
                                                   FAIL [app] (the fixture error), exit 0; bad-flow fixture:
                                                   5 errors named (header, tickets, smoke, optional/hides,
                                                   does-not-exist-button), exit 1
  node --test runner/test/mobile.test.ts          -> 8/8
  Task 7: mobile/README.md, Phase 3C decisions, bugs/README line
  Task 8: npm test                               -> 129/129
  ./gates/run.sh 3c                              -> GATE PASSED: phase 3c (16/16, first run)

Gate:
  ./gates/run.sh 3c -> GATE PASSED: phase 3c
  (16/16: package ids, typecheck, Metro bundles for both platforms, byte-identical shared copies, test id
   contract incl. all 48 required ids + 5 dynamic prefixes, kebab-case, testID-first on 25+ elements, flags at
   start + platform address + no addresses in screens, no SEEDED BUG, six flows clean under lint/list for both
   surfaces, bad flow rejected with every problem named, recorded runs for both surfaces with the right
   surface/platform/build, missing entry -> 2 and lock -> 3, old surfaces still pass, docs, gates intact)

Earlier gates:
  ./gates/run.sh 3b -> GATE PASSED | 3a -> GATE PASSED | 2c -> GATE PASSED | 2b -> GATE PASSED |
  2a -> GATE PASSED | 1c -> GATE PASSED | 1b -> GATE PASSED | 1a -> GATE PASSED | 0 -> GATE PASSED
  ./scripts/privacy-check.sh -> OK (324 files scanned)
  npm test -> 129/129

Behaviours seen in a real browser / on a device (honest split):
  - NOT run on a simulator: the phase says a simulator build is not required and the gate only type-checks and
    bundles; I did not run `npx expo run:ios` or any Maestro flow live (no Maestro is installed here either).
  - Verified by running commands: typecheck (strict), Metro bundling for both platforms (real Metro runs through
    the actual asset plugin), lint/list/recorded-run through the real runner CLI, and 129 unit tests.
  - The mobile UI itself (the screens' behaviour on a device) is verified only by: the port being line-by-line
    from the working web app (whose behaviours were browser-verified in phases 2A-3B), the test-id contract
    checks, and typechecking. Everything a simulator would show remains owner-verified later, as the phase
    states.

Not verified:
  a live iOS/Android run of the app or of any Maestro flow (no simulator/maestro in this environment; the gate
  explicitly does not require it - the owner runs the simulator checks afterwards)

Questions:
  none written to docs/mock-project-questions.md - the expo-asset bundling quirk was resolved WITHOUT a new
  dependency (the committed metro.config.js), and it is documented in the decisions file instead

Decisions:
  docs/mock-project-decisions.md "Phase 3C": byte-identical shared copies; in-memory token; chips instead of a
  picker; the new surfaces and their folder; the committed metro.config.js workaround with its upstream evidence
  (reproduced on the official blank template); screens built before App.tsx so every typecheck stays green.
