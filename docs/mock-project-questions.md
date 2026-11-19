# Mock project: questions for the owner

## Q1 (phase 1b): the be-demo gate fixture is invalid YAML - RESOLVED

The owner fixed the fixture (the description value is now quoted, the colon replaced with a
hyphen) and regenerated the gate checksums. After the fix, `./gates/run.sh 1b` passes 19/19,
including `a scenario applied before start turns its backend flags on at boot`. Kept here as
a record; no action outstanding.

- **Gate test:** `gates/phase-1b.test.ts` -> `test('a scenario applied before start turns its backend flags on at boot')`
- **What happened:** the test ran `control/cli.ts scenario apply be-demo` against
  `gates/fixtures/scenarios-be/be-demo/scenario.yaml` and expected exit 0. The apply failed
  because line 2 of that fixture was not valid YAML:

  ```yaml
  description: Gate fixture: turns a backend bug and a backend mode on at start
  ```

  An unquoted plain scalar cannot contain a colon followed by a space, so every YAML parser
  rejected the file ("Nested mappings are not allowed in compact mappings at line 2, column 14").
  Verified directly with the `yaml` package (the parser phase 1A ordered us to use).

- **Why I could not fix it:** the file lives under `gates/`, which the builder must never edit.

## Q2 (phase 3d): the phase-3c gate contradicts the phase-3d orders - OPEN, blocking

Phase 3D is implemented and `./gates/run.sh 3d` passes 10/10, but the chain requires every
earlier gate to still pass, and two tests in `gates/phase-3c.test.ts` are now structurally
impossible to satisfy. Both gates were committed together in e2e051d ("Add phase 3c and 3d
prompts and gates") and neither has changed since.

- **Test 1:** `the mobile app has no seeded bugs yet (the baseline must be correct)`
  (gates/phase-3c.test.ts:92) asserts `!/SEEDED BUG/.test(allText())` over
  mobile/src + App.tsx. The phase-3d gate (`code: every mobile bug is a small flag-guarded
  branch`, gates/phase-3d.test.ts:44-54) asserts the exact opposite: `SEEDED BUG <id>` for all
  eight MOB ids over the **identical file set** (both gates use the same walk of mobile/src +
  App.tsx with the same `/\.tsx?$/` filter). The 3D phase file (Task 3) orders exactly those
  comments. No file placement, and no honest wording, can satisfy both.

- **Test 2:** `runner: recorded runs for ios and android` (gates/phase-3c.test.ts:120) runs
  `--suite regression` against `gates/fixtures/mobile-recording.json`, which has entries for
  six cases, and expects exit 0 with six records. Phase 3D adds five regression flows
  (Task 4: "list must show 11 flows"), and the 3d gate's own test requires 11 runs for the
  regression suite; both gates also assert (gates/phase-3c.test.ts:148 and the 3D order) that a
  recording missing an entry must fail with exit 2. So the 6-entry recording against an
  11-flow suite can only produce exit 2 - the runner is behaving as ordered.

- **What I suspect:** the phase-3c gate is stale relative to phase 3D; the two tests above
  describe the pre-3D world (the first test's own message says "phase 3D adds the bugs;
  phase 3C must be baseline only"). They would need an owner update - drop the "no seeded
  bugs" test, and point the recorded-runs test at `mobile-recording-11-<surface>.json` - plus
  checksum regeneration (`OWNER_GATES_UPDATE=1 node gates/verify.mjs --update`).

- **Why I stopped:** I cannot edit `gates/`, and every honest implementation of phase 3D
  makes these two tests fail. Details of what passes and what does not:
  `docs/mock-project-blocked.md`.

