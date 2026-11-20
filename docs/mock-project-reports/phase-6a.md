# PHASE 6A REPORT

Built:
  control/ui/server.ts        - (Task 1) the control UI server: `node control/cli.ts ui [--port <n>]`
                                   (default 4030, --port 0 a free port; busy port exit 3), 127.0.0.1 only,
                                   foreground until SIGINT/SIGTERM, FIRST stdout line `UI http://127.0.0.1:<port>`;
                                   a static route that serves only index.html / app.js / style.css (an exact
                                   whitelist: /../x and %2e%2e are 404); every request that changes something
                                   (non-GET) must carry `X-Control-UI: 1` and a Host of 127.0.0.1:<port> or
                                   localhost:<port>, else 403 and nothing changes. The JSON API: /api/state,
                                   /api/scenarios (a bare array, custom marked, hasKey = the key file exists,
                                   deduplicated sorted bugs, tickets/chat counts of the overlays),
                                   /api/scenarios/<name> (plus the overlay contents for the editor),
                                   /api/scenario/apply|reset, /api/clock (set/advance), /api/registry (the
                                   mode lists imported from control/scenario.ts), /api/tracker, /api/chat,
                                   /api/sources, /api/custom (save), /api/custom/<name> (delete),
                                   /api/stack (GET status with per-service up; POST start/stop as a child
                                   process exactly like the CLI, so the server never hangs). All of it goes
                                   through the control code (scenario.ts, tracker.ts, chat.ts, sources.ts,
                                   lib.ts) - nothing is re-implemented. A bad request is a 400 with
                                   { error, problems }, never a crash (a top-level catch answers 500).
  control/ui/index.html,
  control/ui/app.js,
  control/ui/style.css        - (Task 2) the page: header (scenario, clock, reset, stack status), the clock
                                   bar (set/advance), the scenario list (apply, key/no-key badge, edit /
                                   duplicate, delete for custom ones), the registry browser, the editor
                                   (name, description, clock, bug checkboxes grouped by surface, backend
                                   mode checkboxes, the three integration selects, ticket rows, chat rows,
                                   one document+design editor, save, save-and-apply, the problems box) and
                                   the read-only views (tracker, chat, sources) of what the agents will be
                                   given at the current clock. Every interactive element has a data-testid,
                                   the dynamic ones built from the id (ui-scenario-<name>, ui-apply-<name>,
                                   ui-delete-<name>, ui-edit-<name>, ui-key-<name>, ui-bug-<id>,
                                   ui-mode-<id>). No absolute URL in any served file (relative paths only),
                                   system fonts, light and dark follow the system, keyboard-friendly focus
                                   states, the help line "Custom scenarios have no answer key, so they
                                   cannot be scored yet." next to the editor.
  control/scenario.ts         - (the one choke point) listScenarios / loadScenario now look in the
                                   repository's scenarios folder first, then in the custom folder
                                   (scenarios-local/, override SCENARIOS_LOCAL_DIR); a name in both resolves
                                   to the repository one; an explicit dir argument (the gates' fixtures) is
                                   used as given, so with no custom folder nothing changes for anyone. New
                                   findScenario() also reports where a scenario lives (custom or not).
  control/lib.ts              - scenariosLocalDir() (SCENARIOS_LOCAL_DIR, default scenarios-local)
  control/sources.ts          - sourcesEffective resolves through the choke point when no dir override is
                                   given, so `control sources effective` (and the arena build, and the
                                   scorer) find custom scenarios too
  control/cli.ts              - the `ui` command (arg validation, exit 3 on a busy port, clean shutdown),
                                   the usage line now lists every command
  .gitignore                  - scenarios-local/ (the owner's own scenarios are never committed)
  control/test/ui.test.ts     - (Task 3) 11 tests: the URL-first line and busy-port exit 3; the 403 rule
                                   (no header, foreign Host; nothing changes); clock set/advance/invalid;
                                   the static route and traversal; the listing with custom marking; save +
                                   load back (the formats on disk, the ticket defaults: created one hour
                                   before the clock, initial_status = status, type task); validation errors
                                   (missing fields, unknown bug id, invalid status, bad file name) leave
                                   nothing behind; the repository name clash; the delete rules (repository
                                   refused, unknown 404, applied refused, custom removed); the choke point
                                   (apply, sources effective, tracker effective, arena build, demo-bench
                                   refusing to score a keyless scenario); the required test ids and the
                                   no-URL rule
  docs/mock-project-guide.md  - (Task 3) the "The control UI" section: how to start it, what each part does,
                                   how to build a scenario for the agents to catch things (a ticket with a
                                   hidden instruction; an edited design with a missing test id - including
                                   the `Planted: missing-testids` rule such a design must carry), where
                                   custom scenarios live, that they have no key yet
  control/README.md           - (Task 3) the ui command and the API table
  README.md                   - (Task 3) one line pointing at the guide's control-UI section
  docs/mock-project-decisions.md - (Task 3) "Phase 6A": local only and the header rule, the custom folder
                                   outside the repository, the one choke point, the page may show everything
                                   except key content, no new rules or dependencies

Commands run (results):
  smoke test of the server (curl)              -> the URL line first; the three static files 200,
                                                   /../cli.ts and raw /../../ 404; POST /api/clock 403
                                                   without the header and with a foreign Host; 200 with
                                                   both; /api/state, /api/scenarios, /api/registry,
                                                   /api/tracker, /api/chat, /api/stack all answer
  custom scenario save (curl)                  -> owner-dry-run written as scenario.yaml + overlays/ in
                                                   the same formats; applied through the API;
                                                   `control scenario list` shows it; delete rules behave
                                                   (repository refused, applied refused, unknown 404)
  `control sources effective` on a custom     -> refused with "testid ... is not in the app" for a design
                                                   that lists a testid the app lacks WITHOUT the
                                                   `Planted: missing-testids` marker - the repo's own
                                                   overlay rule doing its job; with the marker (or real
                                                   test ids) it passes
  POST /api/stack with a real stack            -> start: {"ok":true,"output":"stack up: be=4010 ..."},
                                                   GET /api/stack: running true, all five services up;
                                                   scenario apply through the UI reached the running
                                                   backend (the reload request the CLI sends);
                                                   stop: {"ok":true,"output":"stack stopped"};
                                                   hygiene clean afterwards
  node --test control/test/ui.test.ts          -> 11/11 (after one fix: the test called the demo-bench
                                                   shell script through node; it now runs it as a shell)
  ./gates/run.sh 6a                           -> first run 9/10: the overwrite test failed - my save
                                                   validated the MERGED tracker, but the phase's ticket
                                                   defaults (created one hour before the clock) with a
                                                   base ticket's appended history is exactly the
                                                   allowed override; the overlay's tickets are now
                                                   validated one by one (duplicate keys, statuses, dates,
                                                   sprint) -> GATE PASSED: phase 6a (10/10, twice)
  earlier gates (5b ... 0, one at a time,
    waiting for quiet ports before each)       -> 4d failed twice on its guide docs check: my new section
                                                   said "before you apply anything" (and then "the apply
                                                   command in") - the checker reads `apply <word>` in the
                                                   guide's prose and validates the word as a scenario
                                                   name; reworded to "before anything is applied" and
                                                   "applying it (see \"Run a scenario\" above)" ->
                                                   GATE PASSED: phase 4d. All others: GATE PASSED
                                                   (5b, 5a, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a,
                                                   1c, 1b, 1a, 0), and 6a + 5b + 5a re-run green after
                                                   the guide fix
  npm test                                     -> 193/193 (was 182; +11 UI tests)
  ./scripts/privacy-check.sh                   -> OK (456 files scanned)
  ./scripts/hygiene.sh                         -> HYGIENE: clean (no UI server, no stack, no temp folder
                                                   left behind; every smoke-test server was killed and
                                                   its folder removed in the same command)

Gate:
  ./gates/run.sh 6a -> GATE PASSED: phase 6a
  (10/10: the page files, their test ids and no outside resources; server start, the static route,
   traversal and the 403 rule; the busy-port exit 3; state, scenarios, registry, apply, reset and clock
   going through the same code as the CLI; the views showing what the agents will be given; custom
   scenarios saved, loaded back, found by every tool, refused for scoring without a key; invalid input
   refused with nothing written; overwrite clean and delete safe; nothing changing for the other tools
   without a custom folder; repository hygiene and docs)

Earlier gates:
  ./gates/run.sh 5b -> GATE PASSED | 5a -> GATE PASSED | 4d -> GATE PASSED (after the guide wording fix) |
  4c -> GATE PASSED | 4b -> GATE PASSED | 4a -> GATE PASSED | 3d -> GATE PASSED | 3c -> GATE PASSED |
  3b -> GATE PASSED | 3a -> GATE PASSED | 2c -> GATE PASSED | 2b -> GATE PASSED | 2a -> GATE PASSED |
  1c -> GATE PASSED | 1b -> GATE PASSED | 1a -> GATE PASSED | 0 -> GATE PASSED
  npm test -> 193/193
  ./scripts/privacy-check.sh -> OK (456 files scanned)
  ./scripts/hygiene.sh -> HYGIENE: clean

Not verified:
  the look of the page is the owner's to judge (the phase says so): I verified the served files, their
  test ids, their contract and their behaviour through the API, but no human eye has reviewed the layout
  in a browser. One behaviour note: applying a scenario while a stack runs reloads the backend exactly
  as the CLI does; the integration services keep their current mode until the stack restarts (the CLI's
  own behaviour, kept identical on purpose). The gate files were not read at any point; the failing-test
  details above come from the gates' own stdout.

Questions:
  none - the two 4d guide failures were my own wording ("apply anything", then "the apply command in")
   and were fixed by rewording, not by touching or questioning the gate.

Decisions:
  docs/mock-project-decisions.md "Phase 6A": local only and the header rule, the custom folder outside
  the repository, the one choke point, the page showing everything except key content, no new rules or
  dependencies.
