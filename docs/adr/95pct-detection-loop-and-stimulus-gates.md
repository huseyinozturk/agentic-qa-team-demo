# A 95% bug-kill bar, a bounded feedback loop and stimulus gates

*Owner decision of 26 December 2026. Steps 0b and 1 are implemented. Steps 2 to 5
are decided and not implemented.*

## Context

The December 2026 specs, measured again on a sound stack, kill **87 of 102**
seeded bugs (85.3%), between 12 and 16 of 17 per run
(`docs/adr/variance-preflight-diagnosis-2026-12.md`). The diagnosis of the misses
showed three patterns that the pipeline already sees or could see without a model:

- a check reads a value twice and does nothing in between, so it cannot fail;
- a rule has blocked cases only, so everything is covered and nothing is tested;
- a deterministic gate or the auditor points at a weak spot, and the pointer ends
  in a report that nobody turns into a better test.

## Decision

**The product bar is a bug-kill rate of at least 95%. Below 95% is a failure.**

The team has to be better than the bar to pass it reliably. If every bug were
found independently with the same chance, a pooled series of 102 chances, which
needs 97 kills, would pass about 60% of the time at a true rate of 95%, and about
91% of the time at 97%. So the target for the real detection capacity is about
**97%**. This is arithmetic for planning, not a measurement: real misses are not
independent.

A small series is stricter than it looks. One run on 15 bugs passes only with 15 of
15, because 14 of 15 is 93.3%. Three such runs need 43 of 45.

### The ceiling of the current benchmark

| Benchmark | Seeded bugs with a documented basis | Highest honest rate |
| --- | --- | --- |
| TokenMart, `flaky-environment` and `conflicting-specs`, three runs each | 96 of 102 | 94.1% |
| ClearLedger | 15 of 15 | 100% |

The `conflicting-specs` overlay replaces `mock-tools/designs/cart.md`. It drops D3
(the campaign error is cleared on every new attempt), which
`WEB-campaign-error-sticky` needs, and D8 (the example codes), which
`BE-campaign-expired-applied` needs. That makes 2 bugs in each of 3 runs that no
document supports. The base design states both, and `flaky-environment` keeps it. The
bar of 95% can therefore not be met honestly on this TokenMart mix.

### The steps

"Real" is how the team works at a company. "Bench-only" exists to measure the team.

| Step | Mechanism | Kind | Status |
| --- | --- | --- | --- |
| 0b | Compare every missed bug with the auditor's reports | **bench-only** | implemented |
| 1 | Send two existing warnings back to the writer once | **real** | implemented |
| 2 | Stimulus–Outcome Contract, with stimulus deletion and stimulus receipt gates | **real** | decided |
| 3 | Bounded cross-family audit, additive-only rework, fresh final audit | **real** | decided |
| 3 | Planted defects with a missing stimulus in `v2/evals/audit-defects/` | **bench-only** | decided |
| 4 | Schema v3 (`test_design`) trigger fixes | **real** | decided |
| 5 | ClearLedger as the primary ground for the 95% bar | **bench-only** | decided |

## Step 0b: did the auditor see it? (bench-only, implemented)

`v2/evals/variance-funnel.ts` compares each missed bug with the per-area audit
reports of the run. It is read-only and costs `$0`.

| Status | Meaning | Total |
| --- | --- | --- |
| `direct` | a disagreement targets a case, a check item or a spec of the missed bug | `auditor_flagged_direct` |
| `area-only` | the auditor flagged something else in an area of the bug | `auditor_flagged_area` |
| `none` | audited, and nothing there was flagged; for a bug without a rule or a case, every area with cases was audited | `auditor_missed` |
| `no-audit` | no readable report covers the bug, not every area was audited for a bug without a rule or a case, or the probe table does not know it | `auditor_missing` |

The report holds ids, categories and severities, never the auditor's text. A direct
hit shows that the auditor pointed at the right place. It does not prove that the
auditor named the defect, so the total is an upper bound for what step 3 could win
from listening to it. The result for the December runs is `[not measured]`: their
run folders were not opened for this record.

## Step 1: two warnings go back to the writer once (real, implemented)

The logic is in `v2/orchestrator/warning-routing.ts`. The gates, `spec_lint`,
`validate_output` and the reports share it.

| | `flag:unstimulated-reread` | Blocked-only rule |
| --- | --- | --- |
| Goes to | the automation engineer | the analyst |
| Fix | add the state-changing action between the two reads | move every documented part into its own ready case |
| Or say why it stands | `// opt-out: unstimulated-reread — <reason>` on the check or directly above it, or an entry in `warning_opt_outs[]` | `blocked_only_acknowledged: true` with `blocked_only_reason` or `unblock_attempted`, on the rule or on every clarification that blocks it |
| Stays visible in | `work/mapping/`, the run report, the auditor's input | the run report and `work/prd-analysis.md`, as untested |

The rules of the loop:

- **On for every profile.** The engine routes the first output of an analyst or
  automation job that has such a finding. A gate function called on its own does not
  route unless `routeWarnings` is set. There is no profile switch.
- **At most one round per job and input.** An attempt that fails before the gate can
  judge its warnings, for example on its schema, does not spend the round. After the
  round the finding is a warning again, and it never fails a job by itself. A skipped
  job keeps the record of its round. New inputs or a new execution start a new round
  with fresh attempts, also for a paused or interrupted job, and the old output file is
  removed so that no old opt-out speaks for the new input.
- **No retry is lost.** A round for warnings alone adds one attempt, so
  `max_retries` stays available for errors. A job that has reached a budget cap gets
  no round.
- **A reason has to say something.** It needs at least 15 characters after spaces are
  collapsed, and two real words that do more than repeat the flag. Control, bidi and
  zero-width characters are refused. This is a word check: it stops filler, not a
  wrong reason in good words. A refused reason is reported as refused, never dropped.
- **No invented expectation.** The feedback says so, and an honest acknowledgement
  always passes. The text of a reason is the writer's claim: nothing verifies it, and
  the mapping tells the auditor to.
- **The gate and the tools agree.** `spec_lint` and `validate_output` answer as the
  gate of the same attempt will, so a writer can settle the finding in the same turn.
  When one entry of `warning_opt_outs[]` is malformed, neither counts any of them.

Limits:

- The answer to a round is judged like any other output. When the retries are already
  used up, a writer that breaks its output while answering fails the job, although the
  output before it had warnings only.
- A flagged check without an item id can only be opted out by a comment.
- Case suggestions are not routed.
- The effect on the kill rate is `[not measured: pending owner approval]`.

## Step 2: Stimulus–Outcome Contract (real, decided)

Each check names the action that should cause its outcome. Two deterministic gates
use that:

- **Stimulus deletion:** the spec runs again without the action. A check that still
  passes does not test the rule.
- **Stimulus receipt:** the run shows that the action really reached the target.

Both stay general: they work for any surface, and they hold no name, route or value of
an application under test.

## Step 3: a bounded audit loop (real, decided)

Until now an auditor finding goes to a person and never back to the writer. That
protects the independence of the audit, and it also leaves known gaps open. The
owner approved this change:

1. **Bounded cross-family audit.** The findings of the auditor go back to the writer,
   for one round, or two at most.
2. **Additive-only rework.** The writer may add checks, cases and stimuli. Every
   earlier `expect()` must still be there, and a deterministic subset check refuses
   the rework otherwise. The specs are linted again and must pass three clean runs.
3. **Fresh final audit.** A new auditor that has seen neither the critique nor the
   rework notes writes the independent report, and that report goes to a person.

Kill-matrix results, seeded bug ids and probe data never enter the loop. A loop that
sees the answers measures nothing. Application failures still go to development, and
no test is changed to make a failure pass.

**Bench-only part:** `v2/evals/audit-defects/` gets planted defects with a missing
stimulus, so we can measure whether an auditor finds them before we rely on it.

## Step 4: Schema v3 triggers (real, decided)

The `test_design` obligations do not fire where they should, or fire where they
should not. The work covers `state_sets`, the `stateTransition` cues in English and
Turkish, "ignored" as a cue for a refusal, false boundary cues, and a stronger sample
of forbidden transitions.

## Step 5: where 95% is measured (bench-only, decided)

ClearLedger becomes the primary ground for the bar, because all of its 15 seeded
bugs are documented. TokenMart stays a second, separate series with its ceiling
printed beside it. If the overlay of `conflicting-specs` is ever fixed, that is a new
protocol version, and its results are never pooled with those of December 2026.

## Consequences

- `v2/profiles/tokenmart.yaml` and the first prompt of every job are unchanged, and
  the parity tests guard that. The feedback loop is new, though: a later run is not
  the December 2026 pipeline, and its numbers are never pooled with that series.
  `v2/EVAL-PROTOCOL.md` needs a dated amendment that says so before the next live
  series. It is not written yet.
- A run can cost one more model turn per analyst and automation job.
- No live run was made for this record.
