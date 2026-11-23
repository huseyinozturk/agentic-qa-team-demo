# PHASE 6D REPORT

Built:
  scripts/team-config.ts        - (Task 1) the team settings: the model of every role and a lock that
                                     restricts the team to the Claude login. The file is
                                     <MOCK_STATE_DIR>/team.json (git-ignored) or TEAM_CONFIG; format
                                     { auth?, lockApi?, models? }, every key optional; roles are the five of
                                     the roster; a model is opus, sonnet, haiku or a full claude-... id
                                     (the selectable list is opus, sonnet, haiku, claude-opus-5-5,
                                     claude-sonnet-5-5, claude-haiku-5-5); anything else is refused
                                     everywhere. Commands: show [--json], set-model, set-auth, lock-api,
                                     reset, effective-auth, locked. The invariant: lockApi true never sits
                                     with auth "api" (the lock on stores auth subscription; api while
                                     locked is refused with a message that says locked; a hand-edited file
                                     that breaks the invariant is refused when read, never silently fixed);
                                     a missing file means the defaults; every refusal is exit 2 and leaves
                                     the file unchanged. The module exports what the UI and the arena need
                                     (read, validate, apply a patch, write, remove, view), and importing
                                     it has no side effects.
  scripts/arena.ts              - (Task 2) when TEAM_CONFIG names a file, the arena carries the effective
                                     roster (the settings' model per role, the roster's for the rest) into
                                     its docs/qa-team/roster.json AND the model: line of its
                                     .claude/agents/<role>.md, so the two always agree; a broken settings
                                     file refuses the build. Without TEAM_CONFIG the arena is unchanged
                                     (verified byte-identical by test).
  scripts/run-agent.sh          - (Task 2) every claude call (both modes) gets --model <the role's model
                                     from the roster of its folder> - the arena carries the effective one,
                                     so cost.tsv records what was really passed. QA_API_LOCK=1 with mode
                                     api exits 2 with "api is locked" before claude or a key is even
                                     looked for.
  scripts/demo-bench.sh         - (Task 2) with TEAM_CONFIG: the auth of the agents run is the explicit
                                     --auth, then QA_AUTH, then the settings' effective auth, then api; a
                                     locked team refuses api with "api is locked" BEFORE the money gate,
                                     the claude check and any call; a locked run exports QA_API_LOCK=1; a
                                     broken settings file is refused with its problems. Without
                                     TEAM_CONFIG: exactly as in 6C (verified: the api default, the key
                                     carried, no lock). MODE, AUTH and COST lines and Demo complete. stay.
  scripts/cost-report.ts       - (Task 2) the JSON gains a top-level "models": { role: [sorted unique
                                     models] } from the model column; the table shows the models of each
                                     role and of the total; the per-role and total fields do not change.
  control/ui/server.ts         - (Task 3+4) GET /api/team (the show --json view, never the file's path);
                                     PUT /api/team (auth?, lockApi?, models? - validated whole: an
                                     unknown role, a bad or non-string model, a bad auth, a non-boolean
                                     lockApi, an unknown key, lock-with-api in one patch are all 400 with
                                     problems and nothing is written; the lock on stores auth
                                     subscription; api while locked is refused); DELETE /api/team
                                     (idempotent). POST /api/run: the auth is the request, then QA_AUTH,
                                     then the settings' effective auth, then api; the run gets the
                                     settings' path as TEAM_CONFIG; a real-agents request that resolves
                                     to api while locked is 400 containing "locked", no run created; a
                                     recorded-team run is not affected by the lock. /api/auth's mode
                                     default follows the settings when QA_AUTH is unset (its four keys
                                     unchanged). GET /api/apps (read-only): services web/backend/payment/
                                     sellers/shipping with their URLs from WEB_PORT/BE_PORT/PAYMENT_PORT/
                                     SELLERS_PORT/SHIPPING_PORT (defaults as in control/stack.ts) and a
                                     real probe (800 ms), the sign-in code, the stack command, the iOS
                                     simulators from `xcrun simctl list devices available -j` ([] when
                                     the call fails) and the Android findings (adb, emulator, sdk) with
                                     the commands always shown.
  control/ui/index.html, app.js,
  style.css                    - (Task 3+4) a Team tab (ui-tab-team) with the panel ui-team: one model
                                     select per role ui-team-model-<role> (the roster default marked), the
                                     auth select ui-team-auth, the lock checkbox ui-team-lock-api
                                     ("Claude login only, never the API"; while ticked the API option of
                                     both auth selects is disabled), ui-team-save, ui-team-reset,
                                     ui-team-status (what is saved, the errors of a refused save, the
                                     honest sentence about paid extra usage). The Run panel's auth select
                                     and cost text follow the settings; the cost table shows the models
                                     per role. An Apps tab (ui-tab-apps) with the panel ui-apps:
                                     ui-apps-services (each service with its address and an up/down mark),
                                     ui-apps-web (a link that opens the site, disabled-looking and
                                     explained while the web is down), ui-apps-ios and ui-apps-android
                                     (the simulators and the commands, each with a copy button; the
                                     Android findings in words), ui-apps-status (the sign-in hint, the
                                     stack command) and a refresh button. The panel starts nothing.
                                     A background refresh no longer re-renders the Team panel, so it can
                                     never clobber in-progress edits (a save re-renders it explicitly) - a
                                     real bug the concurrent tests found.
  scripts/test/team-config.test.ts - 3 tests: the defaults and every command; set-model/set-auth/lock-api
                                     with every bad input refused and the file unchanged; the lock
                                     invariant (on stores the login, api refused while locked, off then
                                     api, a lying or unreadable file refused, reset idempotent).
  scripts/test/bench-team.test.ts  - 3 tests: the arena models (both copies agree, defaults kept, a broken
                                     file refuses the build); run-agent passes --model in both modes from
                                     its folder's roster and QA_API_LOCK refuses api before anything; the
                                     bench follows the settings (locked default = the login with
                                     QA_API_LOCK exported and no key anywhere, api by flag or env refused
                                     before the money gate, unlocked settings followed, a broken file
                                     refused, no TEAM_CONFIG = unchanged 6C).
  control/test/team-api.test.ts    - 2 tests: GET/PUT/DELETE /api/team (every refusal listed, the lock
                                     stores the login, the path never served, reset idempotent); the run
                                     auth defaults through the settings (api -> subscription -> locked)
                                     with full stub runs between, the locked api request refused, the
                                     recorded run unaffected, a broken settings file refused.
  control/test/apps-api.test.ts    - 2 tests: addresses from the port variables with real up/down probes
                                     (two tiny listeners this test owns), the simulators from a fake
                                     xcrun; and a machine with no tools at all (a node-only PATH):
                                     empty simulators, the tools named as missing, the commands still
                                     shown.
  control/test/ui-team-apps-browser.test.ts - the phase's Playwright browser test: change a model and the
                                     lock on the Team tab, save, see the saved state (and the disabled API
                                     options, the settings file on disk, the run panel following the
                                     login); open the Apps tab and see the web link with the right port,
                                     the explained down state, the sign-in hint, the commands with copy
                                     buttons; the panel started nothing.
  docs/mock-project-guide.md    - (Task 5) "Choosing the models and the billing" (the file, the Team tab,
                                     the command line, what the lock does and does NOT do - the paid
                                     extra usage warning and where to check it - how the models reach the
                                     run, comparing two models, the cost report) and "Opening the apps
                                     yourself" (the stack, the web site and the sign-in code, the four
                                     services and their ports, the iOS simulator steps with what the
                                     first build does, the Android emulator steps - stated as NOT verified
                                     on the development machine - and a "something does not work" list).
  mobile/README.md              - (Task 5) one paragraph pointing at the guide's section and the Apps tab.
  README.md, control/README.md,
  docs/mock-project-decisions.md - (Task 6) one line in the README; /api/team, /api/apps and the new
                                     /api/run default in control/README; the Phase 6D decisions (the
                                     settings file and who reads it, the lock and its invariant, --model
                                     and the two copies, the honest money note, the read-only Apps panel).

Commands run (results):
  claude --help                                 -> --model exists and takes an alias or a full name; the
                                                   help text does not state its precedence over an agent
                                                   file's model: line, so both copies are kept in step and
                                                   --model is passed explicitly
  team-config by hand                          -> the defaults, set-model, set-auth, lock-api on, api
                                                   refused while locked, a hand-broken invariant refused,
                                                   an unreadable file refused, a full claude- id accepted,
                                                   reset
  the Task 2 chain by hand                      -> the arena carries the models (roster + agent lines
                                                   agree); --model passed from the arena in both modes;
                                                   cost rows record the effective model; locked bench:
                                                   api by flag and by env refused before the money gate,
                                                   the broken file refused, unlocked settings followed,
                                                   no TEAM_CONFIG unchanged
  node --test scripts/test/team-config.test.ts -> 3/3
  node --test scripts/test/bench-team.test.ts   -> 3/3 (after fixing MY OWN assertions: the clean claude
                                                   child env carries no QA_AUTH/QA_API_LOCK on purpose -
                                                   run-agent.sh consumes them - so the stub sees the key
                                                   and nothing else)
  node --test control/test/team-api.test.ts     -> 2/2 (after pinning a fake claude in front of the real
                                                   one on this machine - see the honesty note)
  node --test control/test/apps-api.test.ts    -> 2/2 (after fixing my own test: the backend port variable
                                                   is BE_PORT, and the no-tools case needs a node-only
                                                   PATH)
  node --test control/test/ui-team-apps-browser.test.ts -> 1/1 (after two real fixes: the lock interplay
                                                   looked at the saved state instead of the ticked
                                                   checkbox, and a background refresh re-rendered the Team
                                                   panel - clobbering in-progress edits; both fixed in the
                                                   page, verified three consecutive concurrent runs 6/6)
  npm test                                      -> 226/226 (was 215; +11)
  ./scripts/privacy-check.sh                    -> OK (481 files scanned)
  ./scripts/hygiene.sh                          -> HYGIENE: clean

Gate:
  ./gates/run.sh 6d -> GATE PASSED: phase 6d
  (11/11: team-config defaults, set, validation and the login lock; the arena carrying the effective models
   with the repository files untouched; run-agent passing --model and honouring the lock; cost-report
   listing the models per role; the bench following the team config (login by default, the models, the
   lock); GET/PUT/DELETE /api/team; a UI run using the settings; GET /api/apps (addresses, up/down,
   simulators, Android tools); the page's Team and Apps panels; docs and own tests. A fake claude stands
   in everywhere - no model was called.)
  First run: 9/11 - and it HUNG for two hours: the gate, on a failing test, left a
  listener open so the node process never exited (the owner diagnosed this, fixed it on the
  gate side and killed my hung run - the working-tree changes under gates/ are that owner-side
  fix, not mine). The failing test was the /api/apps one: the `sdk` field must be a BOOLEAN
  (true when a folder is found at ANDROID_HOME / ANDROID_SDK_ROOT / the default place, false
  otherwise - the same kind of value as adb and emulator), not the folder path; my API
  returned the path. I found and fixed it the same way before the findings file arrived
  (sdk: boolean; the page now says "an Android SDK (ANDROID_HOME, ANDROID_SDK_ROOT, or
  ~/Library/Android/sdk)" in words), my own test gained the ANDROID_HOME case -> the second
  run, with the owner's fixed gate, printed GATE PASSED. The findings file (sweep round 1)
  listed exactly this one item; it is closed.

Earlier gates:
  ./gates/run.sh 6c -> GATE PASSED | 6b -> GATE PASSED | 6a -> GATE PASSED | 5b -> GATE PASSED |
  5a -> GATE PASSED | 4d -> GATE PASSED | 4c -> GATE PASSED | 4b -> GATE PASSED | 4a -> GATE PASSED |
  3d -> GATE PASSED | 3c -> GATE PASSED | 3b -> GATE PASSED | 3a -> GATE PASSED | 2c -> GATE PASSED |
  2b -> GATE PASSED | 2a -> GATE PASSED | 1c -> GATE PASSED | 1b -> GATE PASSED | 1a -> GATE PASSED |
  0 -> GATE PASSED
  npm test -> 226/226
  ./scripts/privacy-check.sh -> OK (482 files scanned)
  ./scripts/hygiene.sh -> HYGIENE: clean

Not verified:
  no real claude call was run (only claude --help and claude auth status, both model-free); every agents
  path in the tests used a fake claude. The Android emulator steps are written from the repo's own
  configuration (mobile/src/config.ts, expo docs) and were NOT verified on the development machine (no
  emulator image installed) - the guide and the Apps tab say so. The iOS simulator list was verified live
  (13 simulators found); the full expo build was not repeated during this phase.

Honesty note (a real incident, reported in full): my first version of control/test/team-api.test.ts
spawned the UI server without pinning a fake claude, so two of its subscription agent runs reached the
REAL claude CLI on this machine (which is logged in). No model conversation happened - five real claude
calls cannot fit in the ~5 seconds those runs took; the calls failed fast and the runs were marked
failed - and the owner's cost.tsv was never touched (the rows go to each run's own arena). The test now
pins a fake claude in front of the real one, and every other agents-running test already did. No money
was spent, but the mistake was real and is recorded here.

Questions:
  none.

Decisions:
  docs/mock-project-decisions.md "Phase 6D": the settings file and who reads it, the lock and its
  invariant, --model and the two copies of the model in the arena, the honest money note, the read-only
  Apps panel.
