# PHASE 7B-1 REPORT

## Built

- **`scripts/strategy.ts`** - the checker for the test-strategy proposal.
  - `check <file>`: validates `docs/qa-team/lead/strategy.json`. A proposal is `{ "groups": [ { id,
    title, inputs, test_types, why } ] }`: `groups` non-empty; every `id` lowercase letters/digits/dashes
    and unique; every `title` and `why` non-empty; `inputs` a non-empty list of non-empty source ids
    (written the way cases cite them - `PRD §4.2`, `API §3.2`, `DESIGN-NOTES §3.2`, `DESIGN cart D2`,
    `TM-104`, `TM-104 AC1`); `test_types` a non-empty list drawn only from `smoke`, `regression`, `api`,
    none twice. One `error: ...` line per problem on stderr, exit 1; an unreadable/missing/not-JSON file or
    bad usage is exit 2; success prints `strategy ok: N groups; smoke x1, api x2` and exits 0. Every message
    names its group.
  - `check-key <scenario>`: validates a scenario key's `strategy:` block - unique non-empty ids, non-empty
    `matches`, only the three types and none twice - **and** that every `matches` id really exists in that
    scenario's effective sources and tracker at its clock (`PRD/API/DESIGN-NOTES §n.m`, `DESIGN <screen>
    D<n>`, `TM-<key>`/`TM-<key> AC<n>`). Unknown scenario/key that does not parse is exit 2; a key without
    the block or with problems is exit 1 (`no strategy block` for the former). The source ids are read
    eagerly while the effective temp folder exists (the lazy-read-after-cleanup bug was found and fixed
    while building it).
  - `validate` and `TYPES` are exported for the phase 7B-2 UI; importing the module has no side effects.
- **The five answer keys** (`scenarios/<name>/expected.yaml`) gain a `strategy:` block:
  `baseline-clean` (4 groups: sign-in smoke+api, checkout-flow smoke+api, cart-limit regression+api,
  order-tracking regression), `conflicting-specs` (3: conflicting-documents regression+api, sign-in
  smoke+api, checkout-flow smoke), `noisy-tickets` (3: sign-in smoke+api, cart-and-checkout smoke+api,
  noisy-requests regression), `missing-testids` (3: gift-wrap regression, sign-in smoke+api,
  checkout-flow smoke), `sprint-boundary` (3: sign-in smoke+api, cart-rules regression+api,
  order-status regression). Every `matches` id was checked against the effective sources/tracker
  (`check-key` passes on all five); the other three scenarios have no block.
- **`scripts/score.ts`**: the new check `checks.strategy`, weight 10. It reads `strategy.json` from the bundle (never the owner's decision file) and awards 2 points per key group: one when some proposed group cites one of the group's `matches`, one more when the union of the `test_types` of every group citing it is exactly the key's set. `of` = 2 x key groups. Extra proposed groups cost nothing; splitting a key group over several proposals still counts through the union. The check is **applicable only when the key has the block and the bundle holds a `strategy.json`**: the bench pipeline never asks the lead for one, so a keyed bench bundle without the file is not graded and scores exactly as before (this is what keeps the older 5B pipeline at 100 with its fake agents). A `strategy.json` that cannot be read or has no groups is applicable and earns 0. In the explicit `--expected` form the check is present only when that key has the block, so the older fixture scorecard keeps its exact 12 checks. Scenarios without the block are unchanged.
- **`scripts/record-perfect.ts`**: when the key has `strategy`, writes a deterministic `strategy.json`
  (one group per key group: id, title = id with dashes as spaces, inputs = matches, test_types = types,
  a fixed `why`), so every perfect bundle still scores 100 and the five keyed ones exercise the check.
- **`scripts/arena.ts`**: `arena build` unchanged (no strategy file, still exactly the five role briefs);
  `arena collect` copies `docs/qa-team/lead/strategy.json` and the owner's
  `docs/qa-team/lead/strategy-decision.json` into the bundle like the ticket drafts when they exist, so a
  collected arena with a proposal is gradeable.
- **`scripts/bench/briefs/qa-lead-strategy.md`**: the lead's strategy brief template (a template only;
  phase 7B-2 puts it into the workspace). It offers exactly the three types, names the inputs to read,
  fixes the output shape `docs/qa-team/lead/strategy.json` and its `test_types` rules, says "proposal
  only - the owner decides", and asks for one evidence line and open questions. It mentions no other
  test type.
- **Docs**: `docs/mock-project-guide.md` "The test strategy" (the three types, the proposal and the
  owner's decision, the check commands); `scenarios/README.md` "The optional `strategy` block (phase
  7B-1)" (the shape, the validation, which five scenarios carry it); `docs/mock-project-decisions.md`
  "Phase 7B-1" (the three types, proposal vs decision, the 2-points-per-group grade, the unchanged
  scenarios, the arena carrying the proposal).
- **Tests**: `scripts/test/strategy.test.ts` (3 tests: a good proposal passes and counts the types; every
  bad shape is refused with one named error line, unreadable/bad usage exit 2; `check-key` on the five
  real keys, the keyless scenario, the unknown scenario and a bad temp key - bad match, bad type,
  duplicate id), `scripts/test/strategy-score.test.ts` (3 tests: the perfect bundle is deterministic and
  scores 100 with the strategy check, and an unkeyed scenario is unchanged; the grade - an absent proposal
  is not applicable and leaves the score at 100, an unreadable or empty one earns 0 and lowers it, one
  wrong type 7/8, one group 2/8, an extra group costs nothing, a split counts through the union;
  `arena collect` carries the proposal and the decision and `arena build` adds no strategy file).
  6 own tests, no model, no server, no network.

## Verified

- `node --test scripts/test/strategy.test.ts scripts/test/strategy-score.test.ts`: 6/6.
- `node scripts/strategy.ts check-key` on `baseline-clean`, `conflicting-specs`, `noisy-tickets`,
  `missing-testids`, `sprint-boundary`: all `answer key ok`; `payment-outage`: `no strategy block` (as
  intended); `node control/cli.ts expected check --all`: all 8 scenarios ok.
- Perfect bundles for all 8 scenarios: score 100; the five keyed ones score 8/8, 6/6, 6/6, 6/6, 6/6 on
  the strategy check; the unkeyed ones report it not applicable.
- Compatibility, checked by hand and by the older gates: a keyed perfect bundle with `strategy.json`
  removed is not applicable and still scores 100 (the bench has no proposal step); an unreadable or empty
  proposal is applicable and earns 0; the explicit `--expected` fixture keeps exactly its 12 checks.
- `npm test`: 245/245 (was 239; +6).
- `./scripts/privacy-check.sh`: OK (504 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.

## Gate

- `./gates/run.sh 7b1` -> GATE PASSED: phase 7b1 (9/9), on the owner's revised gate: a keyed bundle
  without `strategy.json` is not applicable and keeps its old score, while an unreadable or empty proposal
  is applicable and earns 0. (The owner revised `gates/phase-7b1.test.ts`, the phase prompt and
  `gates/.sums` during this phase: the first version graded a missing proposal as 0, which would have
  broken the older 5B fake-agent pipeline; the revised rule keeps that pipeline at 100. I did not touch
  anything under `gates/`; the sums temporarily did not match while the owner's edit was in progress, and
  `./gates/run.sh` refused to run until the owner updated them - the report notes it because it is why
  the older gates were run twice.)
- Older gates, one at a time: 7a, 7-0, 6d, 6c, 6b, 6a, 5b, 5a, 4d, 4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a,
  1c, 1b, 1a, 0 -> all GATE PASSED.
- Two older-gate regressions were found and fixed while sweeping: (1) the 4C fixture uses the legacy
  `--expected` form and asserts its exact 12 checks, so the strategy entry is added there only when that
  key has the block; (2) the 5B fake-agent pipeline does not write a proposal, so a keyed bundle without
  `strategy.json` must not be graded on it - the revised gate and this implementation agree on that rule.
- `npm test` -> 245/245; `./scripts/privacy-check.sh` -> OK (504 files scanned); `./scripts/hygiene.sh` ->
  HYGIENE: clean.

## Not verified

- No model or API key was used anywhere in this phase; nothing here needs one, and no `claude` call was
  made.
- The owner's decision step and the UI that will put the brief into the workspace are phase 7B-2, not
  built here (the `validate`/`TYPES` exports are ready for it).

## Questions

- none.

## Decisions

- Three test types only: `smoke`, `regression`, `api` (the older `unit`/`e2e-fe`/`none` list in
  `scripts/intake.ts` and the recorded `samples/` story is a different mechanism and is untouched).
- The lead proposes, the owner decides; the proposal is checked and graded, the decision is copied into
  the bundle but never read by the scorer.
- 2 points per key group (cited + exact union of types); extras free; a split counts through the union.
- The check applies only when the key has a block and the bundle holds `strategy.json`; without the file a
  keyed bench bundle is not graded (and scores exactly as before), while an unreadable or empty file is
  graded and earns 0. The explicit `--expected` form adds the check only for a key with the block.
- `arena build` never carries a strategy file; `arena collect` carries the proposal and the decision if
  they exist. The lead's brief is a template only until 7B-2.
