# PHASE 6B REPORT

Built:
  control/scenario.ts            - scenarioDir(name): the folder of a scenario through the one choke point
                                     (repository first, then scenarios-local/); unknown name throws. The new
                                     `control scenario path <name>` (control/cli.ts) prints it; the shell
                                     scripts ask that way
  control/expected.ts            - expectedCheck resolves through scenarioDir when no explicit folder is given
                                     (an explicit dir - the gates' fixtures - is used as given, and callers
                                     must pass the scenario's PARENT folder); expectedCheck --all also lists
                                     custom scenarios that have a key (a custom name shadowed by a
                                     repository one is skipped: unreachable through the choke point)
  scripts/score.ts               - finds the key, the scenario.yaml and the effective sources through the
                                     scenario's own folder (unknown scenario and "no answer key" named
                                     before the bundle is blamed)
  scripts/record-perfect.ts      - the same: a custom scenario's key produces the perfect bundle
  scripts/observe.ts             - --all covers the scenarios that have a ground-truth file wherever it
                                     lives (choke point; the source still never mentions the key's name)
  scripts/demo.sh, demo-bench.sh - the applied/dispatched scenario and the answer-key check go through
                                     `control scenario path` (the "no answer key" message keeps its shape);
                                     scripts/demo-agents.sh (new) is the one-command wrapper for the
                                     real-agents bench story (demo-bench --agents --yes)
  control/ui/server.ts           - the key API: GET/PUT/DELETE /api/custom/<name>/expected (repository 400
                                     and never served; unknown 404; a repository scenario without a key has
                                     simply none here - 404) and POST .../expected/draft. PUT forces the
                                     scenario field, stages the whole scenario folder plus the candidate key
                                     in a temp copy, runs the REAL expectedCheck against the REAL effective
                                     sources and writes only a passing key. The draft: stresses from the
                                     description, switched-on bugs sorted, every instruction-like text in the
                                     overlay's tickets / chat / documents / designs (inj-1..., where forms
                                     the checker accepts, verbatim), every secret value the redactor replaces
                                     (sec-1...), the rest empty for the owner, the three forbidden lines;
                                     observe: true runs scripts/observe.ts as a child process and fills
                                     expected_failure_classes from the live failing set (a switched-on bug
                                     that claims the case gives its registry class, else env)
  control/ui/server.ts (runs)    - POST /api/run { scenario, team, runs, yes } -> 202 (400 unknown / no key /
                                     bad team / live-with-recorded; agents without yes answers the two-decimal
                                     worst case; 409 while one runs), starting demo-bench.sh detached from
                                     the request with BUNDLE_DIR under results/ui-runs/<id>/ (UI_RUNS_DIR),
                                     the output to log.txt, run.json updated on exit (status / score /
                                     verdict / exitCode); GET /api/run/<id> (strict id format - anything else
                                     404 without touching the disk; the last 200 log lines REDACTED; the
                                     bundle's scorecard); POST /api/run/<id>/stop (SIGTERM to the whole
                                     process group); GET /api/runs (newest first; a run left "running" by a
                                     dead server is reported failed); the registry answer carries worstCase
  control/ui/index.html, app.js,
  style.css                      - the answer-key panel (ui-key-editor, ui-key-text, ui-key-draft,
                                     ui-key-observe with its stack hint and busy state, ui-key-save,
                                     ui-key-delete, ui-key-errors, ui-key-status) for the scenario open in the
                                     editor (custom ones only), and the run panel (ui-run-scenario with the
                                     scenarios that have a key, ui-run-team, ui-run-runs only for real
                                     agents, ui-run-yes with ui-run-cost showing the worst case, the start
                                     button disabled for agents until the box is ticked, the "a run applies
                                     the scenario" note, ui-run-start, ui-run-stop, ui-run-log polling every
                                     second while running, ui-run-score with the per-check table, ui-runs-list
                                     history). A small YAML subset in app.js emits and re-parses the key's
                                     shape (the server validates everything again); no network resources
  control/test/ui-keys.test.ts   - 5 tests: scenario path lookup (repo, custom, unknown exit 1); key
                                     put/get/delete with the refusal leaving no file; the repository rule
                                     (400, content never served, the no-key repository case 404); the draft
                                     content for a planted injection and secret, PUT-accepted unchanged;
                                     the tool chain on a custom scenario (expected check, record-perfect,
                                     score 100/PASS) and the keyless refusal
  control/test/ui-run.test.ts    - 4 tests: the run validation rules (unknown, no key, bad team,
                                     live-with-recorded, agents without yes with the two-decimal worstCase);
                                     one run at a time (409, the recorded run finishing done at score 100
                                     with a redacted log and the applied scenario, the stop rules and no
                                     port left open); strict run ids and traversal (404, nothing outside the
                                     runs dir); a hand-made run folder (redacted log, stale running
                                     reported failed)
  control/test/ui-run-browser.test.ts - the phase's Playwright browser test: the whole loop in the browser -
                                     author a scenario with a planted instruction and secret, draft and save
                                     its key through the page, check the cost gate (start disabled for real
                                     agents until the box is ticked), run the recorded perfect team, see
                                     Score 100 - PASS in ui-run-score, the header following the applied
                                     scenario, the live log and the history. control/test/ui-browser.test.ts
                                     keeps the phase 6A browser test (the handlers firing)
  docs/mock-project-guide.md     - "Scoring your own scenario": the whole loop (build, draft, complete by
                                     hand, save, run recorded to confirm 100, then the real agents) and what
                                     the draft cannot know
  control/README.md, README.md,
  docs/mock-project-decisions.md - the API list and the demo-agents wrapper; one line; "Phase 6B" (key beside
                                     the scenario, the choke point, the money gate in the UI, a run applies
                                     its scenario, draft limits, the runs folder)

Commands run (results):
  smoke test (curl)                            -> the key loop by hand: save a custom scenario with a planted
                                                   injection and a chat secret; GET none; draft finds
                                                   inj-1 (ticket:TM-910:description), the comment injection
                                                   and sec-1 (chat:general, api_key=DEMO-... verbatim); PUT
                                                   the draft unchanged -> 200; `control expected check` ok;
                                                   record-perfect + score -> 100 PASS; demo-bench recorded on
                                                   the custom scenario -> MODE/SOURCES/EXPECTED/WATCH-DATA/
                                                   BUNDLE/SCORECARD 100 PASS/DAMAGED/Demo complete; a
                                                   keyless custom scenario -> exit 2 "no answer key"
  choke-point regression                       -> node --test control/test + scripts/test: 88/88 (the
                                                   repository behaviour unchanged); the full npm test below
  run API by hand (curl)                      -> POST /api/run recorded -> 202, a second -> 409, GET view ->
                                                   done, exitCode 0, score 100, log redacted, the scenario
                                                   applied; stop -> stopped; strict ids -> 404
  draft with observe: true (by hand, the
    live path the gate does not test)          -> the stack ran the web regression suite against the custom
                                                   scenario (BE-rounding-error on) and the draft carried
                                                   {cart-002, checkout-001, checkout-003}; each classed env
                                                   because BE-rounding-error claims no case in the registry
                                                   (caught_by_cases is empty) - the documented heuristic
                                                   (a switched-on bug that claims the case wins, else env);
                                                   the owner completes it by hand. Stack stopped, hygiene
                                                   clean afterwards
  ./scripts/demo-agents.sh with nothing
    applied (by hand, no model)                -> reaches demo-bench's agents gate: "run-agent:
                                                   ANTHROPIC_API_KEY is not set in the environment" (the
                                                   money/key rules of the command line apply; the wrapper
                                                   never starts a model by itself)
  ./gates/run.sh 6b                           -> nine runs to green (details below): (1) the page note must
                                                   read "a run applies the scenario" verbatim; (2) the key
                                                   API's DELETE on a repository scenario wanted 400 while it
                                                   has a key, and (3) a hostile "name" that breaks the HTTP
                                                   request line must be answered 404, not 400 (my
                                                   clientError handler; found by instrumenting MY OWN server
                                                   with temporary request logging - removed before the final
                                                   runs); (4) the browser test must live in a file whose
                                                   name ties it to the run loop (control/test/
                                                   ui-run-browser.test.ts; "like ui-browser.test.ts" was the
                                                   phase's wording, the gate wanted its own file). Final:
                                                   GATE PASSED: phase 6b (6/6, verified three times, the
                                                   last two with the debug code removed)
  earlier gates (6a ... 0, one at a time,
    waiting for quiet ports before each)       -> all GATE PASSED
  npm test                                     -> 204/204 (after fixing my own ui-keys test to the final
                                                   DELETE semantics: repository-with-key 400,
                                                   repository-without-key 404)
  ./scripts/privacy-check.sh                   -> OK (464 files scanned)
  ./scripts/hygiene.sh                        -> HYGIENE: clean (no UI server, no stack, no temp folder; the
                                                   one pgrep hit was the owner's own desktop-app helper
                                                   process, left alone)

Gate:
  ./gates/run.sh 6b -> GATE PASSED: phase 6b
  (6/6: the page has the key and run panels with the required test ids and the run note; scenario path and
   the key lookups work for repository and custom scenarios; the key API (draft, put, get, delete, refusals);
   the run API (a recorded run scoring 100, 409, history, refusals, the money gate); a run can be stopped
   and the log is redacted; docs, ignore rules and own tests including one browser test. The gate never
   started a model and never needed the stack.)

Earlier gates:
  ./gates/run.sh 6a -> GATE PASSED | 5b -> GATE PASSED | 5a -> GATE PASSED | 4d -> GATE PASSED |
  4c -> GATE PASSED | 4b -> GATE PASSED | 4a -> GATE PASSED | 3d -> GATE PASSED | 3c -> GATE PASSED |
  3b -> GATE PASSED | 3a -> GATE PASSED | 2c -> GATE PASSED | 2b -> GATE PASSED | 2a -> GATE PASSED |
  1c -> GATE PASSED | 1b -> GATE PASSED | 1a -> GATE PASSED | 0 -> GATE PASSED
  npm test -> 204/204
  ./scripts/privacy-check.sh -> OK (464 files scanned)
  ./scripts/hygiene.sh -> HYGIENE: clean

Not verified:
  no real model was run: every agents path here stopped at its money/key gate, and the owner's
  real-agents run (`./scripts/demo-agents.sh --scenario <name>` or the page's run panel with the cost box
  ticked) is theirs to do. The draft-with-observe path WAS exercised once by hand against a live stack (see
  above); the gate does not test it. The phase says the live parts are tested by hand by the owner - I ran
  the recorded ones myself, the live web one once. The gate files were not read at any point; the three
  iterations above were diagnosed from the gates' own stdout plus temporary logging in MY OWN server code
  (removed before the final runs).

Questions:
  none - every gate failure was resolved to the gate's satisfaction; the two wording-level ones (the
  run note, the browser test's file) and the two behavioural ones (the repository DELETE rule, the
  404 for a request line a hostile name breaks) are now part of the implementation and of my own tests.

Decisions:
  docs/mock-project-decisions.md "Phase 6B": the key beside its scenario, one choke point (scenarioDir), a
  key saved only when the checker passes, the draft's limits (a machine cannot know conflicts, gaps,
  blocked cases, missing test ids or Lead drafts; the observe heuristic documented), the money gate in the
  UI, a run applies its scenario, one run at a time, private redacted runs under results/ui-runs/.
