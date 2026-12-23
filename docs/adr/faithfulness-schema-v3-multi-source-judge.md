# Faithfulness judge for schema v3: multi-source evidence and honest denominators

Status: accepted (owner decision, 2026-12-23). Mechanism: **bench-only**. The
judge measures the QA team; no production gate scores faithfulness.

## Context

The December 2026 held-out series reports analyst faithfulness as
`151 / 360 (41.9%)` (`docs/eval-report-2026-12.md`, metric 16 and section 4.1).
Since that series, schema v3 lets a check item cite several statements
(`sources[]`) and marks setup items as `fixture` or `precondition`
(`setup_role`). The judge tooling still passed only the first source to the
judge, so it could not grade a v3 item on the evidence the item cites.

## What the December figure measures

Strict single-source entailment: did the one statement an item cites, taken
alone, fully support the item, as graded by `anthropic/claude-sonnet-5-5` under
rubric version 1.

| Split (by step kind) | Supported | Share |
| --- | ---: | ---: |
| All sampled items | 151 / 360 | 41.9% |
| Items in `check` steps | 133 / 244 | 54.5% |
| Items in `setup` steps | 18 / 116 | 15.5% |

Of the 209 unsupported items, 12 were partly supported and 197 had no support
or a missing premise.

The judge is strict. On the 60-item calibration (κ = 0.628, threshold 0.6) it
agreed with the key on all 31 `unsupported` items and on only 18 of 29
`supported` items: it rejected 11 items the key calls supported. The key
builder produces `unsupported` items only as synthetic perturbations (the
December key file is outside the repository and was not inspected for this
record), so the 31 / 31 does not show how the judge treats subtle, naturally
occurring unsupported items.

## What it does not measure

- **Not a rate of invented rules.** An item is also rejected when its premise is
  split across several statements or lives in fixture data.
- **Not test accuracy.** It does not say whether a spec is correct or whether it
  catches a bug.
- **Not comparable with a future v3 figure as it stands** (see below).

## Decision

1. **Rubric version 2.** `supported` means the cited statements, *taken
   together*, entail the item, with no gap filled from outside them. Every cited
   statement is supplied with its own text.
2. **December calibration is invalid for version 2.** The rubric the judge was
   calibrated on changed. `JUDGE_RUBRIC_VERSION` is 2, so an older report no
   longer authorizes the judge. Before a v3 measurement: rebuild the key,
   recalibrate, pass the held-out gate with `--calibration`.
3. **Version travels with the labels.** Label files record `rubric_version`,
   `judge_model`, `key_hash` and `sample_hash`. A file without a version is read
   as version 1. `--resume` refuses verdicts from another version or sample.
4. **All or nothing on citations.** An item with any unresolved citation is not
   judged; it is counted and listed with the missing statement ids.
5. **Denominator honesty.** A held-out report accounts for every scanned item,
   and the buckets add up to `population_total`:

   | Bucket | Contents | In the sample |
   | --- | --- | --- |
   | `check` | expectation items | yes |
   | `precondition_setup` | v3 setup items explicitly marked `setup_role: precondition` | yes |
   | `setup_unspecified` | setup items without `setup_role` (v2 or unspecified v3) | yes |
   | `excluded_fixtures` | v3 `setup_role: fixture` items (test data, not a source claim) | no |
   | `unresolved_sources` | a cited statement is missing from the inventory | no |
   | `malformed` | missing id, kind, text or source | no |
   | `duplicate_ids` | repeated item id | no |

   Any published v3 share states its numerator, its denominator and the
   excluded fixture count and share.

## Comparing with v2

- v3 leaves fixtures out, while December graded every setup item, and `setup`
  steps were rarely supported (15.5%). A pooled v3 share can rise from that
  exclusion alone, so it is **not** set beside 41.9%.
- The closest v2 reference is the `check` figure, `133 / 244 (54.5%)`. December
  split by *step* kind, so the like-for-like v3 split is
  `breakdown.by_step_kind.check`, not the item-kind bucket `check`. It is still
  only a reference: the rubric differs.
- **Causal boundary.** December measured TokenMart with schema v2. The planned
  ClearLedger (a fictional B2B demo application) series uses schema v3. That
  changes both the application and the schema (and the rubric), so no difference
  may be attributed to schema v3 without an A/B run on the same application
  under the same rubric.

## Known limits

- The calibration sample is stratified by area and key label, not by source
  count. It is not guaranteed to contain multi-source items; the key builder
  warns only when the workspace has none at all.
- Calibration sends every keyed item as an `expectation` item without
  `expected_kind` or `expected_value`, while a held-out item carries its own.
  The two payloads are therefore not identical.
- The held-out sample is stratified by area only. Splits by category or step
  kind describe that sample and are not separate estimates.

## Consequences

- A v3 faithfulness figure needs a new, owner-approved calibration spend before
  any held-out call.
- Existing single-source keys still load. Their labels do not carry over: the
  judge must be run again under version 2.
- Protocol wording: `v2/EVAL-PROTOCOL.md` section 6.2, rubric version 2
  amendment. The December report is left unchanged.
