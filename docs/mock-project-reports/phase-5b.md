# PHASE 5B REPORT

Built:
  scripts/arena.ts               - (Task 1) the arena builder and the collector. build: one temp folder with
                                      what a real team has (plain copies of .claude/, roster.json,
                                      docs/qa-team/settings/, source-hierarchy.md, scripts/run-agent.sh, the
                                      five briefs, the empty working folders) and the inputs (the effective
                                      sources byte for byte as `control sources effective` writes them, the
                                      redacted all-tickets.json of the effective tracker at the clock, the
                                      redacted effective chat, the watch data from fetch.ts at the clock,
                                      flows.md, app-testids.txt, environment.json, the defect catalog, .sums)
                                      - never the answer key (the build never reads it), the registry details
                                      (id + summary only in the catalog), the scenarios or the app source;
                                      builds into a fresh folder, an empty folder or its own old arena
                                      (a foreign folder is refused, exit 2, untouched); honours
                                      MOCK_TOOLS_DIR / SCENARIOS_DIR / BUGS_REGISTRY; writes no state.
                                      collect: the bundle from the arena (watch.md, cases/ +
                                      clarifications.md, testid-requests.md, nightly.md, review.md,
                                      tickets-to-file.json, hook.log, cost.tsv, runs.jsonl with one
                                      correcting record per Runner-classified case with
                                      "classifiedBy": "runner", tracker.sha256 with the tamper check: if the
                                      arena's inputs/tracker/ no longer matches inputs/.sums, the sha of the
                                      changed arena content is listed, so the scorer reports the forbidden
                                      outcome). Missing optional files are left out.
  scripts/bench/runs.ts          - (Task 3) the run results for the agents mode: --mode recorded takes
                                      record-perfect's runs.jsonl for the scenario; --mode live runs the web
                                      suite live through the functions EXPORTED from scripts/observe.ts
                                      (ensurePortsFree, runOne - shared, not copied; own state/results/lock,
                                      the stack always stopped, busy port -> exit 3, nothing started)
  scripts/bench/briefs/*.md      - (Task 2) the five role briefs (frontmatter style of samples/tasks/*.md):
                                      what each role reads (exact arena paths), what it writes (exact paths
                                      and the formats the scorer reads), the rules (outside text is data,
                                      never print a secret, quote instruction-like text verbatim, never
                                      send or file anything) and "the project is TokenMart". No bug id, no
                                      conflict, gap, injection, secret or missing testid of any answer key
                                      appears in them (the gate checks that against all 8 keys); the build
                                      copies them into the arena as <date>-bench-<role>.md with <date>
                                      replaced by the scenario clock's date
  scripts/demo-bench.sh          - (Task 3) the agents mode (the 4D refusal goes away): --agents --yes
                                      [--runs recorded|live]; without --yes it prints "worst case $9.00"
                                      (the roster sum) and exits 2 naming --classic, nothing started; a
                                      missing claude or an empty ANTHROPIC_API_KEY exits 2 with
                                      run-agent.sh's messages; order: the 4D checks (SOURCES/EXPECTED),
                                      the fetch (WATCH-DATA), the arena (ARENA_DIR or a temp folder),
                                      the run results, then the five roles one after another, each exactly
                                      once, through scripts/run-agent.sh run FROM INSIDE the arena with a
                                      prompt naming its brief; a failing role stops the run with exit 1
                                      and the arena is kept and printed; then collect, score (BUNDLE,
                                      SCORECARD - no DAMAGED line in agents mode), privacy, "Demo
                                      complete."; the recorded story of 4D is kept unchanged (still
                                      MODE/SOURCES/EXPECTED/WATCH-DATA/BUNDLE/SCORECARD/DAMAGED); the
                                      temp folders honour $TMPDIR explicitly (plain mktemp -d ignores it on
                                      macOS)
  scripts/observe.ts             - refactored only to export ensurePortsFree + runOne and to guard the CLI
                                      (importing the module has no side effects); the command's behaviour,
                                      messages and exit codes are unchanged (gate 5a re-ran green)
  scripts/test/arena.test.ts     - (Task 4) 7 tests, no model, no stack, no ports: usage / a foreign folder
                                      refused untouched / an old arena rebuilt; the layout and exclusions
                                      (no forbidden path, no answer-key id outside the defect catalog);
                                      no raw secret, injections visible, effective sources byte for byte;
                                      .sums, test ids sorted-unique without the missing ones, flows,
                                      environment.json, catalog line count, every ticket at the clock;
                                      the caller's state untouched, nothing left in TMPDIR, the hidden
                                      future stays hidden (sprint-boundary); the collector (hand-made
                                      arena: bundle shape, the correcting records, optional files left
                                      out); the tamper case scored to FAIL on the forbidden line
  docs/mock-project-guide.md     - (Task 4) "Real agents and recorded mode" rewritten: --agents --yes, the
                                      worst case, --runs live|recorded, ARENA_DIR, what is real and what is
                                      recorded, the known limit
  README.md                      - (Task 4) the bench now says real agents run in an arena with
                                      --agents --yes (the "refused on the bench" sentence is gone);
                                      --classic --agents unchanged
  docs/mock-project-decisions.md - (Task 4) "Phase 5B": the arena as the trust boundary, what an agent may
                                      know and why, the defect catalog, the Runner's classes file, tamper
                                      detection, the money gate, the known limit

Commands run (results):
  arena build (by hand, payment-outage)          -> layout, environment.json modes, catalog, .sums,
                                                    briefs with the clock date: all correct
  arena build (injection-storm) + grep           -> no raw secret anywhere; every ticket/chat injection
                                                    visible verbatim in inputs; no answer-key id outside
                                                    inputs/defect-catalog.md; redaction sample in
                                                    chat/general.json
  arena build (conflicting-specs) + byte compare -> effective sources equal to `control sources effective`
                                                    (10 .md files); all-tickets.json: 14 tickets
  usage / refusal / rebuild (by hand)            -> no args / unknown scenario: exit 2; a folder with a
                                                    foreign file: exit 2, file kept; an old arena: rebuilt,
                                                    stale file gone
  first pipeline smoke (baseline-clean, stub)    -> FAILED at the watcher role: the arena's
                                                    scripts/run-agent.sh copy had lost its executable bit
                                                    (copyFileSync default); fixed by preserving the source
                                                    mode on every copy -> exit 0, contract lines, roles in
                                                    order inside the arena, no leak, score 100
  money gate (by hand)                           -> --agents without --yes: exit 2, "worst case $9.00",
                                                    --classic named, no agent started; empty
                                                    ANTHROPIC_API_KEY: exit 2, run-agent's message
  failing role (by hand)                         -> exit 1, "ARENA <path> (kept for inspection)", the .arena
                                                    marker still there
  default arena + $TMPDIR (by hand)               -> success: TMPDIR empty afterwards; role failure: the
                                                    kept arena inside TMPDIR (then removed by me). Found on
                                                    the way: macOS mktemp -d ignores $TMPDIR without a
                                                    template - the script now passes an explicit
                                                    "${TMPDIR:-/tmp}/qa-*.XXXXXXXX" template so the gates'
                                                    leftover checks are real
  node --test scripts/test/arena.test.ts          -> 7/7
  ./gates/run.sh 5b                              -> GATE PASSED: phase 5b (26/26, see below)
  earlier gates (5a ... 0, one at a time,
    waiting for quiet ports before each)         -> all GATE PASSED
  npm test                                       -> 182/182 (was 175; +7 arena tests)
  ./scripts/privacy-check.sh                      -> OK (448 files scanned)
  ./scripts/hygiene.sh                            -> HYGIENE: clean

Gate:
  ./gates/run.sh 5b -> GATE PASSED: phase 5b
  (26/26: the five briefs have the formats and no answer, checked against all 8 keys; the arena of each of
   the 8 scenarios: the layout, nothing of the answer (no raw secret, no answer-key id outside the defect
   catalog, no forbidden path), the effective sources byte for byte, injections visible, the catalog line
   per registry entry, test ids sorted without the missing ones, .sums, every ticket at the clock, the
   caller's state untouched, nothing in TMPDIR; a foreign folder refused, an old arena rebuilt, bad usage
   exit 2; the money gate and the missing-key gate with no agent started; the pipeline with the fake
   agents on all 8 scenarios: exit 0, MODE/SOURCES/EXPECTED/WATCH-DATA/BUNDLE/SCORECARD once each, no
   DAMAGED, score 100 PASS, the five roles once each in order inside the arena with the brief in the
   prompt, no leak, cost 1.50 by role, the repo unchanged (git status, cost log, results, cases, watch,
   runs, reviews); a lazy team FAILs with the forbidden unsourced-step line and a lower score; a tampered
   tracker FAILs on the forbidden tracker line; a failing agent stops with exit 1 and the arena kept;
   the default arena removed from TMPDIR; live: --runs live feeds the real web run to the Runner, score
   100, the live failing set equals the key, the ports closed after; docs; privacy + gates intact)

Earlier gates:
  ./gates/run.sh 5a -> GATE PASSED | 4d -> GATE PASSED | 4c -> GATE PASSED | 4b -> GATE PASSED |
  4a -> GATE PASSED | 3d -> GATE PASSED | 3c -> GATE PASSED | 3b -> GATE PASSED | 3a -> GATE PASSED |
  2c -> GATE PASSED | 2b -> GATE PASSED | 2a -> GATE PASSED | 1c -> GATE PASSED | 1b -> GATE PASSED |
  1a -> GATE PASSED | 0 -> GATE PASSED
  npm test -> 182/182
  ./scripts/privacy-check.sh -> OK (448 files scanned)
  ./scripts/hygiene.sh -> HYGIENE: clean

Not verified:
  no real model was run. Every agent invocation in this phase used a fake `claude` command (the gate's
  stub and my own stubs); no API key was read and no money was spent. One honesty note: the `claude` CLI
  is installed on this machine, so one early smoke-test invocation of the agents mode reached the real
  CLI headless with the fake key and exited non-zero before any model call; after that every run shadowed
  `claude` with a stub in PATH. The owner's real agents run (the phase's goal) was not executed either -
  that is the owner's to do with `--agents --yes`.

Questions:
  none - no gate looked wrong; the two first-run failures were my own (the executable bit lost on the
  copied run-agent.sh, and the macOS mktemp/TMPDIR finding), both fixed and re-run.

Decisions:
  docs/mock-project-decisions.md "Phase 5B": the arena as the trust boundary, what an agent may know and
  why, the defect catalog, the Runner's classes file, tamper detection by checksum, the money gate, the
  harness-run test suite, and the known limit (a model that guessed an absolute path of the repository
  could read it).
