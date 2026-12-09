# LLM judge implementation

## Context

Roadmap decision D5 (`docs/roadmap-agentic-qa.md`, "Evaluation: deterministic
checks first, judges only after calibration") allows LLM judges for exactly two
questions: analyst faithfulness (does the cited source text support a check
item?) and auditor validity (is a flagged disagreement grounded in its
target?). A judge is trusted only after it agrees with the human key: Cohen's
kappa at least 0.6 on a stratified sample of at least 60 keyed check items. The
judge's model family must differ from the family that produced the work, and
workspace content may leave the machine only after the owner approves the
external provider. That approval is the owner's open decision on sending case
content to a judge model of another provider (Leantime ticket #179). Day 13
builds the $0 code path first; live judge calls happen in the consolidated
live phase after that approval.

Two implementations are reasonable: a TypeScript-native G-Eval judge inside
`v2/`, or DeepEval as a Python metric library. The question is not whether
DeepEval can compute a faithful score; it can. The question is where the
judge's invariants, calibration data and failure modes should live.

## Candidates

1. **TypeScript-native G-Eval** in `v2/evals/judge.ts` and
   `v2/evals/calibrate.ts`. Rubrics are immutable constants; the transport is a
   `JudgeCaller` seam; a fake caller makes the tests deterministic; the same
   `node --test` runner and CI script cover it.
2. **DeepEval** as the primary judge. DeepEval ships G-Eval and a wider metric
   catalogue, a pytest integration, dataset handling and Confident AI
   dashboards. It requires a Python runtime and a separate dependency and CI
   lane.

## Comparison

- **Runtime and CI footprint.** The native path adds no runtime dependency. It
  runs under the existing Node toolchain, the existing type check and the
  existing test command. DeepEval adds a Python virtual environment, pinned
  Python packages and a second test runner. That is a second supply chain to
  audit for a component that makes at most two binary decisions per item.
- **Determinism and bias controls.** Both approaches can pass a temperature of
  0 and a written rubric. The native path enforces the rest in code, before or
  right after the caller runs:
  - `temperature: 0` is a literal type on every `JudgeRequest`;
  - the judge family must differ from the producer family, an unknown or
    ambiguous family is refused (fail closed), and a model id that names
    another family than the declared one is refused, so a model cannot be
    relabelled to pass the rule;
  - a caller is external unless it declares `external: false`, and an external
    caller without owner approval is refused before it is invoked;
  - the graded input is framed as untrusted data, never as instructions;
  - `validateJudgeVerdict` rejects unknown fields, a missing or reordered
    rubric step, an out-of-range score, and a verdict that disagrees with its
    score or its failed steps (for example `supported` below a score of 1).

  A DeepEval adapter would need a wrapper to reproduce those checks, and every
  wrapper is another place where prompt, rubric and schema can drift from the
  version the calibration was measured on.
- **Typed handoffs.** The judge receives `CaseCheckItem` and
  `AuditDisagreement` values from the orchestrator's schemas and is
  type-checked against those exact types. `validateJudgeInput` also refuses,
  before any request is built, an analyst input without a case id, an item
  source or a supplied source (or with a duplicate source id), and an auditor
  disagreement without an id, category, reason and suggested fix, or whose
  `target_ref` is not the supplied target. An absent optional field is left
  out of the INPUT block, so the graded payload is always valid JSON. A Python
  adapter would serialize a second, hand-maintained copy of each shape.
- **Calibration and the gate.** Cohen's kappa, the stratified sampler and the
  `kappa >= 0.6` gate are part of the orchestrator's decision to trust a
  judge. Keeping them next to the judge means one report, one seed and one
  threshold. `assertJudgeCalibrated` recomputes every condition from the
  report, including kappa from its agreement matrix, so a hand-edited `trusted`
  flag or kappa does not pass. The matrix may use only the labels `supported`
  and `unsupported`: an inherited key such as `toString` or an extra category
  padded in to lift the kappa is refused, and a non-finite kappa never counts
  as a match. An empty judge model id is refused too, because it names no
  model the report could bind to. Splitting the metric into Python would make the
  gate depend on a subprocess result and on a second statistics
  implementation.
- **FinOps.** The Day 13 cap is USD 8. The audit-defect evaluation
  (`v2/evals/audit-defects/eval.ts`) defaults to that cap, checks it before
  each shard starts, pauses instead of overspending, and reports a run cut
  short on its own, outside every average. Without an explicit estimate, the
  next call is priced at the previous call's cost on the same shard, so a
  small triage call never prices a large area call. Both report writers
  refuse an output folder that is a symlink or a file; the evaluation checks
  it before the first paid call. DeepEval's dashboards are a
  third-party service; using them would add a data export that needs its own
  owner approval and an accounting path separate from the run report.
- **What DeepEval is genuinely better at.** An enterprise that already
  standardizes on DeepEval's metric catalogue, dataset management or Confident
  AI dashboards gets a familiar workflow and less bespoke statistics code. That
  value is organizational, not technical for this narrow task.

## Decision

Adopt the TypeScript-native G-Eval judge as the primary implementation.
`v2/evals/judge.ts` owns the two immutable rubrics, the temperature invariant,
cross-family enforcement, the owner-approval gate and strict verdict
validation. `v2/evals/calibrate.ts` owns the deterministic stratified sample,
Cohen's kappa, the calibration report and the gate that blocks unkeyed use.

Keep DeepEval strictly as an optional external Python adapter behind the
`JudgeCaller` seam. It is not a core dependency, not part of `npm test`, and
not required to run a judge, a calibration or an audit evaluation. An adapter,
if built later, must accept the same request (task, rubric version, ordered
steps, JSON contract, temperature 0) and return a response that passes the
native `validateJudgeVerdict` before any gate can see it.

## Consequences

- One language, one lockfile and one CI path own the judge. There is no Python
  virtual environment to provision on a laptop, a runner or a Linux jail.
- We own rubric wording, prompt construction and validator maintenance. A
  rubric change invalidates calibration and must bump the rubric version: a
  test pins a fingerprint of the rubric text to `JUDGE_RUBRIC_VERSION`, so an
  edit without a bump fails CI, and a calibration report measured on another
  version no longer authorizes the judge.
- The judge module does not count cost: `JudgeCaller` has no cost field. A
  live caller must report and cap its own spend; that belongs to the live
  phase, together with the owner-approved budget.
- A future DeepEval adapter needs a process bridge, timeout handling, cost
  accounting and tests proving that its output passes the same validator. None
  of that is on the Day 13 critical path.
- The fake caller (`createFakeJudgeCaller`, declared `external: false`) is the
  only caller used in the $0 phase. It exercises the real validation path with
  no provider traffic. The calibration CLI never calls a model: it prints a
  sample plan (`--plan`) or reads judge labels produced elsewhere.

## Usage rule

A judge is used only for analyst faithfulness and auditor validity. It may
score an unkeyed scenario only when Cohen's kappa is at least 0.6 on a
stratified keyed sample of at least 60 items with both labels in the key,
measured with the current rubric version for the same judge model, when its
model family differs from the producer's family, and when the owner has
approved the external provider. The rule is written once as
`CALIBRATION_RULE` in `v2/evals/calibrate.ts` and rendered in every
calibration report.

The code refuses rather than warns, in two places. `assertJudgeCalibrated`
throws for a report that fails any calibration condition, or that belongs to
another judge model or family than the one about to run; the calibration CLI
exits non-zero for an untrusted report. `runJudgeTask` refuses an external
caller without owner approval on every call, whatever the calibration says.
No pipeline stage calls the judge yet, so any future caller on an unkeyed
scenario must call `assertJudgeCalibrated(report, use)` first.

## Status and caveats

- No kappa, recall or precision has been measured yet. Every number waits for
  the owner-approved live phase; the $0 phase proves only the code paths, on
  fake callers and fake auditor runners.
- The twelve planted audit defects apply to a synthetic finished run built by
  `createSyntheticAuditEvalWorkspace` (two area shards and triage), not to a
  copy of a Day 11 development run, because those runs live outside this
  repository. Each defect refuses to plant on a target that is not in its
  clean synthetic state (the exact spec text, or the clean triage class).
  Every clean spec performs its case's action before it asserts, and every
  file the auditor's read list names exists (`work/testability.json`,
  `inputs/env-capabilities.json`, `inputs/designs/`, `e2e/web/support.ts`), so
  a flag on an unplanted part of the run is a real false positive, not a gap
  in the fixture.
- An auditor claim needs at least 3 completed runs
  (`MIN_AUDIT_EVAL_RUNS_FOR_CLAIM`). When the cap stops the evaluation before
  all requested runs complete, pass^k is reported as unmeasured (null), not as
  zero.

## Revisit conditions

Reconsider DeepEval as the primary implementation if the team standardizes on
its metric catalogue or dashboard workflow, if the evaluation grows well beyond
two binary judge tasks, or if a Python service is already operated and audited
for this purpose. Any replacement must keep the immutable rubric, the
temperature 0 invariant, the cross-family check, the owner-approval gate, the
kappa threshold and the USD cap unchanged, and must pass the existing
deterministic tests before it can influence a gate.
