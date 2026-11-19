# PHASE 4A REPORT

Built:
  mock-tools/designs/{sign-in,catalog,product,cart,checkout,order,order-tracking}.md - (Task 1) the seven base
                                     design documents, exactly the required shape (title, Screen id, owner line,
                                     >=4 elements with real app testids, >=3 D-behaviour lines, no Planted marker),
                                     every behaviour true of the baseline app
  control/sources.ts                - (Task 3) knownTestIds() (literals + template patterns from web/src and
                                     mobile/App.tsx + src), parseDesign (incl. the Planted marker),
                                     checkDesign/checkDocIds, sourcesCheck() (base validation),
                                     sourcesEffective() (base + overlays into --out with sources.json: path,
                                     origin base|overlay-replaced|overlay-added, sha256, planted; manifest-driven
                                     cleanup of only its own earlier output; byte-identical output)
  control/scenario.ts               - (Task 2) validateScenario extended: docs/designs overlays must exist, stay
                                     inside the scenario folder (no .., no symlink escape), contain only .md files
                                     directly (no sub-folders) - errors named exactly as specified
  control/cli.ts                    - `sources check` and `sources effective <scenario> --out <dir>`
  control/test/sources.test.ts      - 10 tests (Task 3 asked >=6): parseDesign + Planted, unknown testid /
                                     duplicate D ids, duplicate § ids, knownTestIds, base check (clean + broken),
                                     effective replace/add/origins/determinism/foreign-file survival, plain
                                     scenario = base, the four bad-overlay validations, duplicate-id and
                                     unplanted-testid refusal + Planted acceptance, unknown scenario
  runner/src/webrun.ts              - hardening found during this phase: extractJson() takes the first complete
                                     JSON document from the Playwright output file when its tail is corrupted
  control/test/stack.test.ts        - flakiness fix found during this phase: the last stack test that still left
                                     SHIPPING_PORT unset now pins a free port
  mock-tools/README.md, scenarios/README.md, docs/mock-project-decisions.md - (Task 5) the design file shape,
                                     the citation table (PRD §4.2 / API §3.1 / DESIGN-NOTES §4.1 / DESIGN cart D2),
                                     the overlay rules, the three commands; the scenarios README's designs:/docs:
                                     keys; the Phase 4A decisions

Commands run (results):
  Task 1 check: node control/cli.ts sources check    -> "sources ok" (after the seven files; first CLI version had
                                                       a broken --out parse of my own, fixed immediately)
  Task 2/3 hand checks against the gate fixtures     -> ov-ok: prd replaced (75), api-spec base, release-notes
                                                       added, cart design replaced ("line count"), wishlist
                                                       added, sign-in base, origins + sha256 + sorted paths all
                                                       correct; ov-planted: accepted, planted:
                                                       ["missing-testids"]; ov-unplanted: refused naming
                                                       gift-wrap-toggle; ov-dupid: refused naming prd.md + 1.1;
                                                       ov-missing / ov-bad-type / ov-subfolder / ov-escape:
                                                       each named and exit 1; ov-ok applies; determinism: two
                                                       outputs byte-identical, keep-me.txt survives two runs;
                                                       mobile-clean: 10 files all base, prd == base
  node --test control/test/sources.test.ts           -> 10/10 (one test needed a plain-scenario fixture my
                                                       scenarioTree call had skipped - my test bug, fixed)
  Task 4 (SOURCES_DIR): searched scripts/ for readers of mock-tools/docs|designs -> NONE exist (fetch.ts reads
                                                       tracker+chat, briefs.mjs reads samples/tasks, intake +
                                                       lead-check read the old demo's fixtures/docs). Written in
                                                       the decisions file and skipped, exactly as the phase file
                                                       allows ("do not invent one"). No SOURCES_DIR test needed.
  npm test                                          -> first run: 1 failure in be/test/shipping "no shipping
                                                       service at all" - a REAL race of mine: three older
                                                       control/test/stack.test.ts tests started stacks without
                                                       pinning SHIPPING_PORT, so their shipping service bound the
                                                       default 4023 while node --test runs test files in parallel
                                                       (be/test/shipping expects 4023 free). Pinned all of them
                                                       -> 142/142
  ./gates/run.sh 4a                                 -> GATE PASSED: phase 4a (11/11, first run)
  all earlier gates                                 -> first tight sweep: 3b/3a/2c failed intermittently.
                                                       Investigated with a background port monitor: gates 2b/2c/
                                                       3a (owner files, cannot edit) run their stacks' shipping
                                                       on the default 4023, and my last unpinned stack test plus
                                                       a corrupted-tail Playwright JSON output amplified the
                                                       collisions. Fixed my two contributions (SHIPPING_PORT
                                                       pinning + extractJson). Two full no-sleep sweeps after
                                                       the fixes: all 12 gates pass, twice in a row
  ./scripts/privacy-check.sh                        -> OK (369 files scanned)

Gate:
  ./gates/run.sh 4a -> GATE PASSED: phase 4a
  (11/11: base design shape + real testids; sources check on base + broken; every existing § id still present and
   unique; effective replace/add/origins/sha256; deterministic + foreign files survive; plain scenario = base;
   Planted accepted / unplanted refused; duplicate § refused and named; bad overlay folders named and apply
   refuses; effective refuses invalid scenarios; docs mention everything)

Earlier gates:
  3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 -> all GATE PASSED (run twice back-to-back with no pauses after the
  flakiness fixes; see Commands run)
  npm test -> 142/142
  ./scripts/privacy-check.sh -> OK (369 files scanned)
  git diff --stat -- gates/ .claude/ -> empty (never edited; the one .sums line in the diff registers the owner's
  new untracked phase-4b.test.ts and was not written by me)

Not verified:
  nothing required by this phase - no simulator or browser is needed here, and every check was run. (For honesty:
  the design documents' "behaviour true of the baseline app" claims rest on the browser-verified behaviours of
  phases 2A-3B plus this phase's mechanical testid checks, not on a fresh device run.)

Questions:
  none - no gate looked wrong; the intermittent 2b/2c/3a port-4023 collisions came from stacks in those owner
  gate files binding the default shipping port while other work runs; my contributions to the collisions are
  fixed, and two full consecutive sweeps pass. Not written as a question since the gates pass as ordered.

Decisions:
  docs/mock-project-decisions.md "Phase 4A": the Dn design id style and why; overlays are not cross-checked
  (conflicts are phase 4B's point) while duplicate ids inside one file are refused; the Planted marker's purpose;
  the manifest-driven output cleanup; Task 4 skipped with the evidence that no tool reads mock-tools/docs|designs.
