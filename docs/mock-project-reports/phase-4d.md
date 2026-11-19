# PHASE 4D REPORT

Built:
  scripts/demo-classic.sh            - (Task 1) a plain `cp` of yesterday's demo.sh; sha256
                                         d0107cde93c3e065f63bf46bd5856f9da97798b4ff29efbc5a977081f337c939 (verified
                                         byte for byte, still works from scripts/ via its own cd)
  scripts/demo-bench.sh              - (Task 2) the bench story: --agents refused at once (exit 2, names
                                         --classic); no scenario / unknown scenario / no answer key -> exit 2
                                         (the last says "no answer key"); a non-empty BUNDLE_DIR without
                                         tracker.sha256 refused untouched; otherwise emptied and used; one
                                         mktemp -d temp folder with a trap on EXIT/INT/TERM; Node version
                                         check; six real steps: bench checks (check-agents, guard self-test,
                                         sources check, expected check, registry validate -> SOURCES ok /
                                         EXPECTED ok), fetch at the scenario clock -> WATCH-DATA
                                         tickets/messages/redactions/flagged (one redacted + one flagged
                                         example in the narration), the recorded team bundle
                                         (record-perfect, every heading says "recorded", narrated with real
                                         reads: clarifications + resolutions, steps and sourced count,
                                         drafts by kind, BLOCK lines, failure classes, cost), the real score
                                         -> BUNDLE/SCORECARD from scorecard.json (+ the table unless
                                         --quiet), the damaged run (bundle copied to the temp folder,
                                         drafts+watch deleted, Source: text stripped from cases; scored
                                         with --out in the temp folder, never touching the real bundle) ->
                                         DAMAGED, privacy check, "Demo complete."; contract lines
                                         MODE/SOURCES/EXPECTED/WATCH-DATA/BUNDLE/SCORECARD/DAMAGED each
                                         once, own line, no colour, at the start; says npm test is not run
  scripts/demo.sh                    - (Task 1) the dispatcher: --classic -> demo-classic.sh (without
                                         --classic; also with zero remaining args); --scenario <name> ->
                                         demo-bench.sh with all args; else the applied scenario (scenario
                                         status honours MOCK_STATE_DIR; SCENARIOS_DIR honoured for the
                                         answer-key check, and score.ts now names unknown scenarios and
                                         answer-key-less scenarios before blaming the bundle); exec, so exit
                                         codes pass through
  scripts/score.ts                   - (Task 3) in --scenario mode only, the bundle defaults to BUNDLE_DIR
                                         else results/bundle (repo-root relative); the explicit and legacy
                                         modes unchanged; unknown-scenario / no-answer-key named before the
                                         bundle error
  scripts/bench-all.sh               - (Task 4) every scenario with an expected.yaml, alphabetical, its own
                                         MOCK_STATE_DIR + BUNDLE_DIR in one temp folder (trap), one line per
                                         scenario with perfect and damaged score+verdict from the contract
                                         lines (BSD-sed-safe -E patterns); BENCH: all <n> perfect runs
                                         scored 100 (exit 0) or BENCH: FAILED <names> (exit 1)
  scripts/test/score-bundle-default.test.ts - (Task 3) 3 tests: BUNDLE_DIR default scores a real bundle,
                                         missing default bundle exit 2, the explicit form still requires
                                         --bundle
  docs/mock-project-guide.md         - (Task 5) the owner's guide with the exact headings, the real folders
                                         and commands (incl. the literal control scenario apply / clock set /
                                         clock advance forms), plain recorded-vs-real wording
  README.md                          - (Task 5) "The test bench" section (14 lines) linking the guide; the
                                         story paragraph now says without a scenario applied, or with
                                         --classic, the six-phase story plays, and with a scenario applied
                                         the bench story
  docs/mock-project-decisions.md     - (Task 5) Phase 4D: the dispatcher, the byte-identical copy, the
                                         visual walkthrough staying classic, recorded mode always 100,
                                         --agents refused on the bench
  scripts/test/score.test.ts         - one legacy test updated to the Task-3 world: `--scenario gate` now
                                         says "unknown scenario: gate" (the bundle no longer has to be passed
                                         in --scenario mode, so the old "missing argument" text no longer
                                         applies; a bare call still prints usage)

Commands run (results):
  cp + shasum                                        -> demo-classic.sh sha256 d0107cde... (matches the spec;
                                                        protected files untouched, verified again at the end)
  bench by hand (injection-storm, temp state+bundle)  -> first run exit 2: my option loop rejected the
                                                        scenario NAME as an unknown option (fixed: the value
                                                        after --scenario is skipped); then MODE/SOURCES/
                                                        EXPECTED/WATCH-DATA tickets=2 messages=2 redactions=3
                                                        flagged=2 / BUNDLE / SCORECARD 100 PASS / DAMAGED 33
                                                        FAIL / privacy OK / Demo complete, exit 0
  dispatcher checks                                  -> --scenario baseline-clean --quiet: bench story,
                                                        100 PASS, damaged 0 FAIL; no args + scenario applied:
                                                        bench; --agents on the bench: refused naming --classic;
                                                        no scenario: exit 2; unknown: exit 2; web-clean (no
                                                        key): "no answer key", exit 2; foreign BUNDLE_DIR
                                                        refused and the file survived; no-args dispatcher
                                                        first hit an unbound-variable bash bug of mine (fixed
                                                        for both zero-arg and --classic-only paths), then
                                                        classic ran end to end, exit 0
  score.ts checks                                    -> --scenario gate -> "unknown scenario: gate";
                                                        web-clean -> "no answer key"; real scenario + bad
                                                        bundle -> "bundle folder not found" (all exit 2)
  node --test score-bundle-default.test.ts           -> 3/3
  npm test                                           -> one failure: my own Task-3 change made an old test's
                                                        error text stale (the recorded failure in full above);
                                                        updated the test to the new, more precise behaviour ->
                                                        171/171
  ./scripts/bench-all.sh                             -> per-scenario lines with perfect [100 PASS] and damaged
                                                        scores 0/60/18/33/50/40/18/20 FAIL; BENCH: all 8
                                                        perfect runs scored 100 (run twice: before and after
                                                        the sed -E fix - the first run showed empty brackets
                                                        because BSD sed needs -E for alternation)
  ./gates/run.sh 4d                                  -> first run 19/21 (two of my bugs: the dispatcher's empty
                                                        PASSTHRU under set -u, and the guide missing the literal
                                                        "control scenario apply" string) -> fixed -> GATE
                                                        PASSED: phase 4d (21/21)
  earlier gates (4c 4b 4a 3d 3c 3b 3a 2c 2b 2a 1c 1b 1a 0) -> all GATE PASSED
  npm test / privacy-check / bench-all / hygiene     -> 171/171; OK (432 files); all 8 scored 100; see below

Gate:
  ./gates/run.sh 4d -> GATE PASSED: phase 4d
  (21/21: the three scripts exist and parse; the classic byte-for-byte and the
   visual walkthrough untouched; the dispatcher (nothing applied / --classic /
   --agents refused on the bench); bad usage exit 2 with reasons; a foreign
   bundle folder never emptied, an old bundle replaced; the seven exit-criterion
   scenarios applied -> demo.sh -> score.ts end to end; --quiet shows contract
   lines with no headings and --scenario applies by itself; the scorer's
   BUNDLE_DIR and results/bundle defaults plus the old rules; nothing left in
   the temp folder across success, bad usage and bench-all; bench-all one line
   per scenario leaving the owner's state and results untouched; the classic
   story still end to end with --classic; the docs; the answer keys still valid
   + privacy; gates intact)

Earlier gates:
  ./gates/run.sh 4c -> GATE PASSED | 4b -> GATE PASSED | 4a -> GATE PASSED | 3d -> GATE PASSED |
  3c -> GATE PASSED | 3b -> GATE PASSED | 3a -> GATE PASSED | 2c -> GATE PASSED | 2b -> GATE PASSED |
  2a -> GATE PASSED | 1c -> GATE PASSED | 1b -> GATE PASSED | 1a -> GATE PASSED | 0 -> GATE PASSED
  npm test -> 171/171
  ./scripts/privacy-check.sh -> OK (432 files scanned)
  ./scripts/bench-all.sh -> all 8 perfect runs scored 100, exit 0
  ./scripts/hygiene.sh -> HYGIENE: clean (one flag while this report did not yet exist: the
  supervisor session's own watcher - pid 9147, "until [ -f docs/mock-project-reports/phase-4d.md
  ]..." - which is not a process of mine and exits by itself once this file exists and no sweep
  runs; my processes/ports/temp folders: none, as also verified by the gate's own leak test)

Not verified:
  --agents on the bench does not exist: it is refused by design (exit 2, naming --classic), so
  no real model call was made or tested on the bench story. Everything the phase orders was run:
  the bench story on all eight scenarios (through demo.sh, gate 4d and bench-all), the damaged
  runs, the classic story end to end with --classic, all 15 gates, npm test, the privacy check
  and the hygiene check.

Questions:
  none - no gate looked wrong; the first-run failures were my own bugs (recorded above).

Decisions:
  docs/mock-project-decisions.md "Phase 4D": the dispatcher rules and why the classic file is a
  byte-identical copy (gates 0/1A and the visual walkthrough depend on it; a copy cannot drift);
  the visual walkthrough stays classic (the brief puts it out of scope) and the bench shows the
  scorecard; recorded mode plays the perfect team so it scores 100 by construction, kept honest
  by the "recorded" labels and the damaged-run step; --agents refused on the bench because real
  agents there are a later step and silently running them (or a silent recording) would
  overstate the demo.
