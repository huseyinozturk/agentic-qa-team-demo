# Phase 7B-1: the test strategy, its answer key and its grade

**Goal:** before anyone writes a case, the QA Lead decides **what kind of testing each input needs**. The owner wants only three test types: `smoke`, `regression`, `api`. The lead *proposes* groups of inputs with types; the owner decides later (phase 7B-2, the UI). This phase makes the proposal **checkable, answer-keyed and scored**, so we can measure whether the lead chose well:
1. **A checker** for the proposal: `scripts/strategy.ts`.
2. **Answer keys**: five scenarios say which types each group of inputs should get.
3. **A new score check `strategy`** and the matching **perfect bundle**, and the arena's collect step carries the proposal into the bundle.
4. **A brief** for the lead's strategy step (a template file only; 7B-2 puts it into the workspace).

**Read first:** `docs/mock-project-phases/lessons.md`, `docs/mock-project-phases/phase-7-plan.md` (section 7B and the decisions), `scripts/score.ts` (the checks, `resolvesItem`, the weights), `scripts/record-perfect.ts`, `scripts/arena.ts` (build and collect), `scripts/bench/briefs/qa-lead.md`, `scripts/lead-check.ts`, `scenarios/*/expected.yaml`, `scenarios/README.md`, `control/sources.ts`, `docs/mock-project-guide.md`.
**Done when:** `./gates/run.sh 7b1` prints `GATE PASSED: phase 7b1`, gates 7a, 7-0 and 6d down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean`.
No new dependencies. No model is called anywhere in this phase. Do not touch `gates/` or `.claude/`. Do not change the five role briefs, the roster or the role settings.

## Decisions already made (do not reopen)
- **Three types only:** `smoke` (few, fast checks that the app is alive and its core path works), `regression` (a rule or behaviour a user can see that can break when something else changes), `api` (a rule the backend enforces and the API specification states). A group may have more than one. The old list (`unit`, `e2e-fe`, `none`) in `scripts/intake.ts` and the recorded sample `docs/qa-team/lead/strategy.json` is a different, older thing: **leave it alone**.
- **The proposal** is `docs/qa-team/lead/strategy.json` in the arena or workspace:
  `{ "groups": [ { "id", "title", "inputs": ["<source id>", ...], "test_types": [...], "why" } ] }`. Source ids are written the way cases cite them: `PRD §4.2`, `API §3.2`, `DESIGN-NOTES §3.2`, `DESIGN cart D2`, `TM-104`, `TM-104 AC1`.
- **The answer key** gets an optional block in `expected.yaml`:
  ```yaml
  strategy:
    - id: sign-in
      matches: ["PRD §1.1", "API §1.1"]   # a proposed group covers it when it cites any of these
      types: [smoke, api]                 # exactly this set
  ```
  The owner decides what a team should have chosen; the key states it. The key is never visible to the agents (nothing in the arena or the workspace may carry it).
- **The grade** (`checks.strategy`, weight **10**, `applicable` only when the key has a `strategy` block **and the bundle contains a `strategy.json`**: the bench pipeline never asks the lead for one, so a bundle without the file must score exactly as before, and the older pipeline gates (5B and later) must keep scoring 100 with their fake agents; a `strategy.json` that cannot be read or has no groups is applicable and earns 0): two points per key group. One point when at least one proposed group cites one of the group's `matches`. One more when the **union of the `test_types` of all proposed groups that cite any of its `matches`** is exactly the expected set. `of` = 2 × number of key groups. An unreadable or empty `strategy.json` earns 0. Extra proposed groups cost nothing. It never reads the owner's decision file; it grades the lead's proposal.
- **Scenarios without a `strategy` block** score exactly as before (the check is not applicable and the other checks are unchanged). The same holds for a scenario **with** a block whose bundle has no `strategy.json`.
- **The five scenarios with a key:** `baseline-clean`, `conflicting-specs`, `noisy-tickets`, `missing-testids`, `sprint-boundary`. No other scenario gets one in this phase.

## Task 1: `scripts/strategy.ts`
- `node scripts/strategy.ts check <file>`: validates a proposal. Exit 0 and one line `strategy ok: <n> groups; smoke x<a>, regression x<b>, api x<c>` (only the types used). Exit 1 and one `error: ...` line per problem on stderr. Exit 2 when the file cannot be read or is not JSON, or for bad usage. Rules: `groups` is a non-empty list; each group has an `id` of lowercase letters, digits and dashes (unique: the message contains `used twice`), a non-empty `title`, a non-empty `why`, a non-empty `inputs` list of non-empty strings, and a non-empty `test_types` list of the three types only, none twice (messages: `invalid test type "<x>"`, `listed twice`). Each message names the group.
- `node scripts/strategy.ts check-key <scenario>`: validates the answer key's `strategy` block. Exit 2 for an unknown scenario or a missing key file; exit 1 with `no strategy block` when there is none; exit 1 when a group id is missing or repeated, `matches` is empty, `types` is empty or not from the three, or a `matches` item **does not exist in the scenario's effective sources and tracker** (use the scenario's effective sources the way `score.ts` does: documents, designs, the tracker at the scenario clock); exit 0 and `answer key ok: <n> groups in <scenario>`.
- Export `validate(doc)` and `TYPES` for the later UI phase. Importing the file has no side effects.

## Task 2: the answer keys
Add the `strategy` block to the five scenarios. Think like a QA lead looking at the inputs of **that scenario** (its overlays change them): the sign-in path and the checkout are `smoke`; a visible rule that can break (cart limit, discount, order status) is `regression`; a rule the API specification states (status codes, limits, webhooks, amounts) is `api`; a group may have two or three. Per scenario at least 3 groups; the base inputs of the project are in `mock-tools/docs/`, `mock-tools/designs/` and `mock-tools/tracker/project.yaml`, overlays in each scenario's folder. Together the five keys must use all three types, and `baseline-clean` must have at least one `smoke` group. Where a scenario's stress is a conflict or a gap (`conflicting-specs`), the conflicting inputs belong to one group. Every `matches` item must pass `check-key`.

## Task 3: score, perfect bundle, arena
- `scripts/score.ts`: the `strategy` check as decided. The scorecard's `checks` object gets a `strategy` entry in the same shape as the others (`applicable`, `got`, `of`, `ratio`, `weight`); the markdown table shows it. Nothing else about the scorecard changes. Perfect bundles of the scenarios without a key must still score exactly 100 as before.
- `scripts/record-perfect.ts`: when the key has a `strategy` block, write `strategy.json` into the bundle: one group per key group (`id` = the key's id, `title` = the id with dashes as spaces, `inputs` = `matches`, `test_types` = `types`, `why` a fixed sentence). Deterministic, byte-identical on a second run. No key → no file.
- `scripts/arena.ts collect`: copy `docs/qa-team/lead/strategy.json` and `docs/qa-team/lead/strategy-decision.json` into the bundle when they exist (as it does for `tickets-to-file.json`). `arena build` is unchanged: still exactly the five role briefs.

## Task 4: the lead's strategy brief
`scripts/bench/briefs/qa-lead-strategy.md`: a task brief in the shape of the others (frontmatter with `id: <date>-bench-qa-lead-strategy`, an `## Ask`, the three types with a line each, the exact output format of the proposal, "a proposal only, the owner decides", `## Result`, `## Evidence`, `## Open questions`). It must say: read every input of the arena (tracker, chat, documents, designs) and `docs/qa-team/source-hierarchy.md`; use only the three types; group inputs that belong together; give a reason for each group; write only `docs/qa-team/lead/strategy.json`. It must not mention any other test type, and must not tell the lead to run a script (the arena has none yet). It is **not** copied by `arena build` and `ROLES` in `arena.ts` does not change.

## Task 5: docs and tests
- `docs/mock-project-guide.md`: a short section "The test strategy": the three types, who proposes, who decides (the owner), the answer key and the `strategy` check, how to check a proposal (`node scripts/strategy.ts check`). `scenarios/README.md`: the optional `strategy:` block. `docs/mock-project-decisions.md`: a decision "Phase 7B-1". Report: `docs/mock-project-reports/phase-7b1.md` (what was built, how to run it, what you could not verify).
- Own tests under `scripts/test/` with `strategy` in the file name, **at least 6**, covering: the validator (good and bad), `check-key` (good, unknown scenario, bad `matches`), the scorer grade (missing, wrong type, partial, extra, split types), the perfect bundle, and the arena collect. Use temporary folders; leave nothing behind.
- Update `gates/.sums` is the owner's job; do not touch `gates/`.

## Do not
- Read, copy or print an answer key into any arena, workspace, bundle input or prompt.
- Change the weights of the existing checks, or the score of any scenario that has no `strategy` block.
- Start a server, a stack or a model call.
