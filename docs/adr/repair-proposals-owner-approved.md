# Owner-approved repair proposals instead of self-healing tests

## Context

A test that edits itself when it fails looks efficient for a day and erodes the
suite for a year. The failure signal is exactly the thing a QA team must keep:
if the app changed, the test is doing its job; if the test is wrong, a human
should see the change and decide. A self-healing test cannot tell those cases
apart reliably, so it hides regressions behind a green run.

Design delta D3 of the v2 plan draws the line:

- an app failure goes to development as a bug;
- an environment failure is an environment note;
- only a settled `selector` or `test` failure is a script problem;
- even then, the pipeline proposes an edit; the owner approves it.

## Decision

Repair is a proposal path, never a write path for a model.

> **Boundary, owner-approved on 27 December 2026.** This record covers every spec that has
> been accepted once. A draft that was never accepted (`accepted_once: false`) is still
> being written, and the planned step 5.4b may fix a proven script error in it, behind a
> guard on the syntax tree. The first acceptance is final: from then on, also after a new
> build of the application, only `repair-proposer` and the owner's approval change the
> spec. See [`stage5-packet-decomposition.md`](stage5-packet-decomposition.md) (decided, not
> implemented).

### 1. Triage asks first

`triage-drafter` is read-only. A finding may carry a `repair` request only when
its class is `selector` or `test` and its confidence is `settled` (the triage
schema in `v2/schemas.ts`, applied by `checkTriageGate` in
`v2/orchestrator/gates.ts`). Web requests need the failing locator and an aria
snapshot reference; an API case can request only `test-data-setup`.

### 2. The orchestrator builds a bounded packet

For every qualifying finding, `buildRepairPackets` in
`v2/orchestrator/repair.ts` builds a `RepairPacket` with:

- the numbered spec, `spec_item_ids`, `design_testids`, the case's check items
  and the failing locator;
- the page's aria tree from the case's Playwright error context (its
  `# Page snapshot`, or the tree after a failed web assertion), never the whole
  evidence file;
- `app-facts` test ids and a failure excerpt;
- watch entries, marked untrusted;
- a hard cap: 48 KB (`48_000` bytes) by default
  (`DEFAULT_REPAIR_PACKET_MAX_BYTES`). A packet that cannot fit is trimmed
  deterministically and records which fields were trimmed.

### 3. A separate role proposes, in one file

`repair-proposer` in `v2/roles.yaml` has a single-file literal write jail to
`work/repair-proposals/<area>.json`: `tools: [Read, Write]`, `mcp_tools: []`,
`reads: [work/repair-packets/<area>/]` and
`writes: [work/repair-proposals/<area>.json]`. Its generated permission config
allows the literal proposal file and nothing under `e2e/web/`. It cannot run a
spec and cannot change the test it is commenting on.

The output is line-ranged edits. A model-written `decision`, `verification`,
`rejection_reasons` or `before_sha256` is rejected as a forged orchestrator
field; the orchestrator computes those values itself.

### 4. Deterministic code enforces all five checks

`checkRepairProposal` and `evaluateRepairProposal` run before the owner sees a
proposal. The five check groups are:

1. **Assertion and item immutability.** AST-normalized `expect(...)` calls must
   be token-identical, including `expect.soft` and `expect.poll`; item ids before
   and after must equal the spec's item set. A repair may not weaken an expected
   value.
2. **Allowed kinds and locator rank.** Only `locator`, `wait`, `navigation` and
   `test-data` edits are accepted. Locators may move up the hierarchy
   (`getByTestId` > `getByRole` > `getByLabel` > `getByText`), never down, and a
   design test id may not be dropped without a replacement. CSS and XPath
   locators are refused. A `semantic-first` target profile has its own rules
   (`v2/orchestrator/locator-policy.ts`, `v2/orchestrator/repair-locators.ts`):
   - The hierarchy is `getByRole` > `getByLabel` > `getByPlaceholder` >
     `getByText`. With a test id allowlist or `testids: all`, `getByTestId`
     comes last, after `getByText`; without test ids a repair may not write it.
   - Every locator an edit removes needs an allowed one in its place, a legacy
     test id included. `getByAltText` and `getByTitle` count like `getByText`
     when a repair replaces them, but a repair may not write them.
   - An ARIA role never becomes another role, and an accessible name the design
     states may not disappear. A text, label or placeholder locator may gain a
     role with the same name. A partly written name may be completed to a
     designed one by whole words only ("Save" to "Save supplier"). A `/regex/`
     name equals a written name only when it stands for exactly that text.
3. **Watch provenance for app changes.** A renamed test id or accessible name,
   or a changed role under a `semantic-first` profile, is an app change, not a
   script error, unless a test-relevant ticket or a
   relevant chat message in `work/watch.json` announces it. Without that
   provenance the proposal is stopped and becomes a finding for development.
4. **Pre-trial validation.** The patched text must parse, pass `lintSpecFile`,
   keep the four-line spec header untouched (`line_start <= 4` is refused), and
   pass a trial run on a throwaway copy. When the case kills seeded bugs, the
   kill-guard reruns it with those flags; a lost kill stops the proposal.
5. **One proposal per case per run.** A second proposal for the same case is a
   finding, not another edit.

### 5. The owner decides, then code verifies the hash

The proposal lands in the Decision Inbox as `dec-repair-<patch_id>` with the
decision `waiting-for-owner`; a proposal the checks stopped lands there too,
with its reasons. `node v2/cli.ts decide --workspace <dir> --id <id> --status
approved` calls `approveRepairProposal` in `v2/cli.ts`; it refuses a proposal
that is not waiting, and `applyApprovedRepairProposal` in
`v2/orchestrator/repair.ts` rechecks `before_sha256` for every edit against the
current spec and applies the edit only when the lines still match. The owner
may approve or reject a repair proposal, never edit it: `decide` refuses
`--status edited` and an edited payload file for a repair, so no hand-changed
edit can skip the checks.

The transition is deliberately narrow: the affected case reruns in a new
execution, its evidence packet is rewritten, the area mapping is rebuilt, and
only the dependent jobs reopen (`triage-drafter`, `repair-proposer:<area>`,
`auditor:<area>`, `auditor:triage`, the post-flow testability pass and the
Stage 9 verify stamp). `priorRetries` and spent usage stay on the job records;
other areas keep their work.

The separate confirmation path is `node v2/cli.ts retest --workspace <dir>
--cases <case-id,...>`: after development fixes a bug, it reruns only the named
failing cases under one new execution id, so the team confirms the fix without
re-running the full suite.

## Honest limitations

- **The kill-guard needs a kill matrix.** A fresh workspace has no
  `work/eval/kill-matrix.json`, so the first repair evaluation records
  `not-applicable`. The protocol measures lost kills after the matrix exists, on
  a copy of the workspace (`v2/EVAL-PROTOCOL.md`, metric 18). A missing matrix
  is not evidence that a repair is safe.
- **Live scenario validation is pending.** `change-rename-chat` and
  `missing-testids` are the planned live checks: the first should produce a
  proposal that cites the announcement; the second should produce a bug draft
  and no proposal. Until the consolidated live run, the repository proves the
  code path with fakes and planted fixtures, not the live model behaviour.
- **A repair can still be wrong.** The checks prove that the edit is narrow and
  keeps assertions, not that the new locator is the right product decision. The
  owner approval and the trial run are the remaining controls.
- **The kill-guard is only as good as the matrix.** If a seeded bug is not in
  the matrix for that case, there is no kill to guard.

## Consequences

- The suite never changes silently. Every applied edit has a proposal id, a
  diff, a hash and an owner decision.
- App changes and script errors are separated by evidence, not by a model's
  confidence alone.
- A repair costs an extra role call and a trial run; that is the price of
  keeping the failure signal.
- A model cannot forge the fields that decide whether its own proposal is safe.

## Revisit conditions

Reconsider only if the repository has a measured repair path that improves the
suite without hiding a seeded regression, the kill-guard is present for every
affected case, and the owner approval still exists as an explicit decision.
Automation of a script fix without those three conditions is self-healing by
another name.
