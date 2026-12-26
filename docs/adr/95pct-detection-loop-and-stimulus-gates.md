# A 95% bug-kill bar, a bounded feedback loop and stimulus gates

*Owner decision of 26 December 2026. Steps 0b, 1, 2, 3 and 4 are implemented. Step 5 is
decided and not implemented.*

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
| 2 | Stimulus–Outcome Contract, with stimulus deletion and stimulus receipt gates | **real** | implemented |
| 3 | Bounded cross-family audit, additive-only rework, fresh final audit | **real** | implemented |
| 3 | Planted defects with a missing stimulus in `v2/evals/audit-defects/` | **bench-only** | implemented |
| 4 | Schema v3 (`test_design`) triggers, refusals for ignored input, stronger transition sample | **real** | implemented |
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

## Step 2: Stimulus–Outcome Contract (real, implemented)

A case names the event that should cause its outcome, and two deterministic gates use
that. Nothing here calls a model, and nothing holds a name, route or value of an
application under test.

### The contract

`cases[].stimulus_contract` (`v2/schemas.ts`) holds the `kind`, a `stimulus_marker`,
the `stimulus_action`, the `outcome_item_ids`, the `discriminating_data` and an
optional `baseline_item_id`. Unknown keys, invisible characters, filler text and item
ids of another case are refused. The word check is the one of step 1
(`v2/reason-quality.ts`).

| Profile | Contract |
| --- | --- |
| `test_design.enforce: true` | required on a ready case that covers a `state_transition` rule, or whose rule or steps speak of a change and its effect, concurrent submissions, combined filters, or ignored, repeated or rejected input (English and Turkish cues). A rule text that rejects input asks this of the cases that refuse, not of the accepted input beside them. `design_exempt` waives none of it |
| any other | optional; a declared contract is checked all the same. The prompts do not mention it |

### The source gate

`v2/orchestrator/stimulus-gate.ts` reads the syntax tree. The spec marks the event once:
`await test.step('stimulus: <marker>', async () => { ... })`, or a
`// stimulus: <marker>` comment directly above a statement. The gate, `spec_lint` and
`work/mapping/` report the same findings.

| Error | Meaning |
| --- | --- |
| `missing-stimulus`, `duplicate-stimulus` | the marker is not there exactly once |
| `stimulus-not-executed` | the step is a declaration, is not awaited, is conditional, may never be reached (an empty or unknown loop, a handler, after a `return`), or stands outside the test |
| `stimulus-no-event` | no awaited request that writes and no user action. A mock or fault mode alone is no event |
| `stimulus-order` | an outcome is asserted before the event, or the baseline after it |
| `stimulus-not-concurrent` | `concurrency`: never two actions in flight at once |
| `stimulus-single-filter` | `filter-combination`: fewer than two different filters with values |
| `stimulus-no-receipt` | `refusal-receipt`: nothing shows that the event arrived |
| `stimulus-returns-value` | the rest of the spec reads something the step wrote: a returned value, an outer variable, a property or a collection. Only `filter-combination` may put the answer of its search into a variable that has a starting value |

`v2/orchestrator/stimulus-trace.ts` follows the code as it would run, also into the
helpers and page objects of the workspace. A helper whose body is known is judged by
that body only, never by its name. Code that may not run is no event.

**The receipt is static.** The gate checks that the spec asserts the answer of the
event, waits for its traffic, or, after a user action, asserts a visible reaction right
after it. That reaction must be a declared outcome item whose role is not `unchanged`. A
check that is always true (`not.toBe(undefined)`, `toBeGreaterThan(-1)`) is no receipt.
The proof that the event arrived is then the passing run of that spec.

**A repair keeps the contract.** The checks of a repair proposal run the source gate on
the patched spec, in `validate_output` and again in the engine. Any finding stops it.

### The deletion gate

`v2/orchestrator/stimulus-deletion.ts` runs the spec without its event, for
`state-change` and `filter-combination`. A refusal leaves everything as it was, so
deleting it would prove nothing.

- It starts after a job's specs pass every other check, and only for specs that the
  job reports as `verified`.
- It replaces the one statement in a copy of the workspace in the temp folder, keeps
  every line number and assertion, and removes the copy afterwards. A symbolic link in
  the workspace is refused.
- The run goes through the runner jail like every other run. The engine does this by
  itself under `test_design.enforce: true`; a run with an injected suite executor needs
  an explicit `stimulusDeletionRunner`.

| Result | When | Effect |
| --- | --- | --- |
| `sensitive` | an assertion fails that names an outcome item (or whose stack leads to one), and the unchanged spec passes in the same place | none |
| `blind` | the spec still passes | blocking `error:stimulus-deletion-blind` |
| `inconclusive` | a crash, a timeout, an infrastructure error, a failure the runner classes as `driver`, `env`, `selector` or `test`, an assertion without an item, another item, files that change during the check, or an unchanged spec that fails too | a warning; never counted as sensitive |
| anything else | the check returned an unknown status | blocking `error:stimulus-deletion-invalid` |

The counts stand in `work/mapping/<area>.md` and the run report. A result belongs to
the exact text of the spec, every helper it loads and the contract: when one of them
changes, for example after a repair, it reads `not run`.

### Verification

`v2/test/stimulus-gate-step2.test.ts` holds five blind specs of a small library desk: a
source value that never changes, the same read twice, a mode without an event, one click
instead of two, and one filter. All five are refused. It also runs real Playwright
against a local server for all three deletion results.
`v2/test/clearledger-fake-e2e.test.ts` runs the deletion through the engine and the
runner jail.

### Limits

- The source gate cannot judge data. An update that writes the stored value is an event
  for it; only the deletion finds that. For `concurrency` and `refusal-receipt` nothing
  runs without the event.
- `sensitive` means that some outcome depends on the event, not that every outcome does.
  When a value must stay the same, the case also has to check that the source changed.
- Cues are words. Wording without a cue asks for no contract, and a cue can ask for one
  that a case does not need.
- An event in a condition, after a conditional `return` or in a loop of unknown length is no
  event for the source gate, also
  when it happens in every run. Write it out.
- Each deletion costs up to two runs of a spec, and no model turn unless the spec is
  blind.
- The effect on the kill rate is `[not measured: pending owner approval]`.

## Step 3: a bounded audit loop (real, implemented)

Before, an auditor finding went to a person and never back to the writer. That
protected the independence of the audit, and it also left known gaps open. The owner
approved this change. The logic is in
[`v2/orchestrator/audit-rework.ts`](../../v2/orchestrator/audit-rework.ts), wired into
the audit stage of [`v2/orchestrator/engine.ts`](../../v2/orchestrator/engine.ts).

| Setting | Profile `audit_rework` | Engine option `auditRework` | Default |
| --- | --- | --- | --- |
| On or off | `enabled` | `enabled` | the value of `test_design.enforce` |
| Rounds per area | `max_rounds` | `maxRounds` | 1; 0 to 2, anything else is refused |
| Clean runs in a row | `clean_repeats` | `cleanRepeats` | 3; 1 to 10, anything else is refused |

The engine option wins. `v2/profiles/tokenmart.yaml` has neither, so nothing changes
there.

### The flow

1. **Rework audit.** The cross-family auditor reads each area with the same prompt as
   the final audit and writes `work/audit-rework/round-<r>/<area>.json`. The audit gate
   judges it as usual: a typed target and a verbatim quote.
2. **Filter.** The writer gets a disagreement only when it is `spec-fidelity` or
   `coverage-gap`, `high` or `medium`, and points at a case, a check item or a spec of
   the area whose case passed in this execution. `source-fidelity` never goes to the
   writer, because acting on it could invent a requirement. A failing case belongs to
   triage. What is set aside is listed in the run report. With nothing left, the area
   is finished.
3. **Additive rework.** The automation role of the surface gets the flagged cases and
   the remarks. It sees no kill-matrix result, no other area and not the rest of the
   audit.
4. **Verification.** `verifyAuditRework` decides, not the writer's answer. See below.
5. **Final audit.** It writes `work/audit/<area>.json`, which feeds the Decision Inbox
   and the report. An area that had a writer is always audited by a new call, also when
   everything was rolled back.

### What a rework has to pass

Before the writer starts, all of `e2e/` is recorded in the control folder, which no
agent can read. Afterwards every changed file is compared with that record.

| Check | Refused |
| --- | --- |
| Scope | any changed, new or deleted file that is not a spec of a flagged case or a new `e2e/web/<case-id>-*.spec.ts` for one, also in a `node_modules` folder; every link; a script in the `.mock-state` folder below `e2e/web/`, where the runner writes. The whole job is undone |
| Additive only | a missing or changed `expect(...)` (each counted), a missing item id, a changed or missing call of a helper that carries an item id or of a local function that asserts, a kept assertion or such a call that moved into a condition, a loop, a `try`, another function or a `test.step` nobody awaits, a new meaning of `expect` or `test`, `test.fail` and its like in any spelling or through `testInfo`, a changed header |
| Static gates | whatever the automation gate refuses for a first spec: lint, syntax tree, mapping, stimulus contract |
| Clean runs | one failure in `clean_repeats` runs, also a crash or an infrastructure error |
| Stimulus deletion | a spec that is `blind`, or one that was `sensitive` and is not shown to be so any more |
| Silence | a new comment, string or spec name that talks about the audit or the review, or repeats a remark: the final auditor would read it. Words of the case itself are allowed |

A failure in one case puts back the files of that case, byte for byte, and names the
reasons. Accepted specs keep their changes. The mapping, the spec hash and the reset
plan of the execution follow, so a resumed run does not run the suite again. An
accepted new spec is listed in `extra_spec_paths` of its automation output, which only
the orchestrator may write.

### The final auditor stays cold

The reads of the final auditor never include `work/audit-rework/`. The engine checks
its jail, its context files and its prompt before every final audit of a workspace that
has a rework, and stops the run otherwise. Kill-matrix results, seeded bug ids and probe
data never enter the loop. A loop that sees the answers measures nothing.

**One audit is not paid for twice.** When the first audit leaves nothing for the writer
and no file it read has changed, its answer becomes the final audit. It was made cold, on
exactly these files. The job record says so in `promotedFrom`, and
`auditRework.areas.<area>.final_audit` in the run state reads `promoted` instead of
`fresh`.

### Resume and budget

Every audit and every judged writer job is in the run state, so a resumed run repeats
none of them. New analyst or automation output starts the area over. The budget caps
pause the run before the next job. A writer that is cut off has its edits undone and
starts again later; one that finished on the cap is judged first, which costs nothing.
After a crash the next run first puts the old files back, the mapping tables included, and
the writer job starts again with all its attempts. When the record of them is
damaged, it stops and says so.

### Bench-only part

[`v2/evals/audit-defects/missing-stimulus.ts`](../../v2/evals/audit-defects/missing-stimulus.ts)
adds three planted defects: a source value that never changes, a state that is read
without the event that causes it, and one submission instead of two at the same time.
They pass every static check. They are opt-in (`loadAuditDefects({ includeMissingStimulus: true })`,
`run-live.ts --include-missing-stimulus`). The twelve defects of December 2026 stay the
default, and results with fifteen are never pooled with theirs. Whether the auditor finds
the new three is `[not measured: pending owner approval]`.

### Verification

[`v2/test/audit-rework-step3.test.ts`](../../v2/test/audit-rework-step3.test.ts) covers
each check with a rollback, the whole pipeline with a fake adapter, the pauses, a crash,
and the three defects. No model was called.

### Limits

- The rule protects assertions, not everything they depend on. A writer can keep an
  assertion and change the data it reads. The static gates and the clean runs catch part
  of that; the final audit is the check for the rest.
- An added assertion that fails every time may have found a real application bug. It is
  rolled back all the same, because no person has judged it. The reason stands in the run
  report.
- The rule reads one spec file at a time. A dropped call of an imported helper that
  carries no item id is not noticed there.
- Whether a text repeats a remark is a word count. A paraphrase passes, and a comment
  that says the same as the remark in the same words is refused although it is true.
- With rework on, the audit stage runs specs, so it needs the application, also in
  `--only audit`.
- Undoing after a crash also undoes edits that a person made to `e2e/` in between.
- A writer that answers through an external bridge cannot rework specs: its edits would
  arrive after the check.
- A later repair of a case with an added spec looks at one of its files only, the first
  by name.
- The effect on the kill rate is `[not measured: pending owner approval]`.

## Step 4: Schema v3 triggers (real, implemented)

The `test_design` obligations did not fire where they should, or fired where they
should not. All of this applies under `test_design.enforce: true`; a Schema v3 case
suggestion is checked the same way, and needs no contract without enforcement. Every cue is
general wording in English and Turkish; no name of an application is in it.

| Part | Before | Now |
| --- | --- | --- |
| Lifecycle wording | English had no cue: only a state word of the profile triggered | "cannot move back", "only moves forward", "once lent, … cannot", "from draft to sent", "yaşam döngüsü", "geri alınamaz" and the like trigger too |
| Ignored, repeated or rejected input | nothing asked for a test | the statement needs one ready case with a refusal step, its `unchanged` item, and a `stimulus_contract` that shows the input arrived |
| False limits | "a second attempt" and `<id>` counted as a limit | a second is a time only as a quantity, and `<` compares only with something to compare |
| Forbidden transitions, more than six | one refusal per state | also one backward transition and one that skips a step; for a terminal state, an event that would leave it |

**The sample stays small.** One case may serve several of these, so a well-chosen
refusal per state already holds the backward and the skipping one. At most two cases
are added. The order of the states comes from a declared state set when one holds every
state of the rule and agrees with its transitions, else from the transitions. Without
such a pair nothing is asked for. An event that leaves an object where it is counts as
neither, and two lifecycles without a transition between them have no common order. The
labels ("backward", "skipped step", "terminal
exit") stand in the design coverage report.

**Five kinds of bugs that nothing forced a test for:**

| Kind | Now asked for |
| --- | --- |
| A figure after the data changed | `independent_oracle`, and a `state-change` contract |
| A filter that is not wired | at least two partitions, and a `filter-combination` contract when the text lists several filters |
| Data that computes to nothing | an independent oracle states at least one figure that is not zero, in the text of a derived item or in the setup it names |
| A failure that a later attempt clears or keeps | a `state-change` contract |
| A control that a role must not see | `rbac`, with one denied case on the screen (not `type: api`), as a role that signs in when one is denied, that expects the control to be absent |

**One contract for a refusal.** A refusal is shown by `refusal-receipt` or `concurrency`.
The design gate, the stimulus gate, the prompt and the method guide read the kinds from
one table (`REFUSAL_CONTRACT_KINDS`). A case that only refuses may not declare
`state-change` or `filter-combination`: nothing changes in it, so its spec would pass
without the event and be sent back every time.

**Open rules and waivers.** "Librarians can create loans; unknown fields are ignored"
leaves the other actors open and still states a refusal. The gate asks for that refusal
case and accepts it, next to the question about the actors. A plain rule answers only for
the testable parts that name it, and not for a technique that another rule of the same
statement models. `design_exempt` is refused on a typed rule and waives only the typed
design, never the refusal case or the contract.

The enforced bench profile
[`v2/profiles/tokenmart-v3.yaml`](../../v2/profiles/tokenmart-v3.yaml) declares the
payment and shipment statuses of the public documents as `domain.state_sets`. The
documents name no status for returns or campaigns, so none is declared.

Code: [`v2/orchestrator/cue-packs.ts`](../../v2/orchestrator/cue-packs.ts),
[`v2/orchestrator/design-obligations.ts`](../../v2/orchestrator/design-obligations.ts),
[`v2/orchestrator/transition-sampling.ts`](../../v2/orchestrator/transition-sampling.ts),
[`v2/orchestrator/stimulus-gate.ts`](../../v2/orchestrator/stimulus-gate.ts). The method
text is in [`v2/skills/test-case-design/skill.yaml`](../../v2/skills/test-case-design/skill.yaml).

### Verification

[`v2/test/v3-triggers-step4.test.ts`](../../v2/test/v3-triggers-step4.test.ts) covers the
cues in both languages with look-alikes, the refusal obligation, the sample on a
lifecycle of six states, the five kinds on neutral statements, and the time every
pattern takes on hostile text. The triggers were also compared before and after on the
628 statements of the demo application's documents: on balance 13 fewer read as a limit
and 6 more as a lifecycle. No model was called.

### Limits

- Cues are word patterns. A rule in words that no pattern knows triggers nothing, and a
  false trigger costs the analyst one `design_exempt` reason.
- A declared state such as `created` or `paid` is also an everyday word, so more
  statements of the bench application now read as a lifecycle.
- An independent oracle passes when any number in its setup is not zero, also one that is
  no figure of the calculation ("2 loans without a fee").
- A limit in a clause that is marked informational no longer triggers through a plain rule
  about another clause. The marked part still needs its reason.
- One refusal case per statement is asked for, not one per ignored field.
- The effect on the kill rate is `[not measured: pending owner approval]`.

## Step 5: where 95% is measured (bench-only, decided)

ClearLedger becomes the primary ground for the bar, because all of its 15 seeded
bugs are documented. TokenMart stays a second, separate series with its ceiling
printed beside it. If the overlay of `conflicting-specs` is ever fixed, that is a new
protocol version, and its results are never pooled with those of December 2026.

## Consequences

- `v2/profiles/tokenmart.yaml` and the first prompt of every job are unchanged, and
  the parity tests guard that. The feedback loop is new, though: a later run is not
  the December 2026 pipeline, and its numbers are never pooled with that series.
  `v2/EVAL-PROTOCOL.md` section 7.8 says so and records the bar.
- A run can cost one more model turn per analyst and automation job. Under
  `test_design.enforce: true` the contract is one more thing a gate can refuse, so it can
  also use up a retry.
- With step 3 an area can cost one more audit, one writer job per surface and three runs
  of each changed spec, or twice that with two rounds.
- No live run was made for this record.
