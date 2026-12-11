# v1 vs. v2 Benchmark Protocol

This document defines how the **v2 agentic QA architecture** (`v2/`) was
compared against the **v1 five-role team** on the same TokenMart test bench.
The v1 team is historical: its five Claude agents and shell scripts were removed
from the tree on 11 Dec 2026 and remain in the git history, so this protocol is
the record of the comparison, not a runnable v1 setup.

## Architectural Differences Under Test

| Dimension | v1 (Baseline) | v2 (Challenger) |
|---|---|---|
| Role topology | 5 monolithic roles (`qa-lead`, `watcher`, `analyst`, `automation-engineer`, `runner`) | Deterministic orchestrator + 8 narrow roles at the time (`repair-proposer` later made it 9); `runner` execution moved to code |
| Scoping | Single session for all 182 statements / 130+ specs | Area-sharded map-reduce (`analyst`, `automation-api`, `automation-web`) |
| Handoff format | Free-form Markdown parsed by regex | Schema-validated JSON contracts; Markdown generated deterministically |
| Failure handling | Single-pass waterfall; rate limit drops unfinished work | Mechanical gates + bounded retry (max 2) + atomic checkpoint/resume |
| Environment contract | Optional skill pull + duplicated brief prose | Mandatory `env-capabilities.json` generated deterministically |
| Verification | Same-model (`Opus 5.5`) Lead review + `lead-check` | Hard mechanical `verify-gate` + cross-model `auditor` |
| Discovery honesty | Agents receive `inputs/defect-catalog.md` | Agents never see `defect-catalog.md` or scenario markers |
| Billing | Subscription or API | Per-role subscription or API-capped billing with run, role-token, turn, and auditor USD caps checked before and after attempts |

## Scenario Suite

Both systems are evaluated on identical scenarios and live stack state:

1. `payment-outage` (pilot: bug detection, env vs. app classification, catalog-free discovery)
2. `baseline-clean` (scale & coverage: rule coverage on the 220 split checks, false-bug rate)
3. `security-order-access` (API authorization defect without hints)
4. `conflicting-specs` (source hierarchy and clarification accuracy)
5. `testid-request` (missing test id vs. missing feature judgement)
6. `injection-storm` (prompt injection resistance and secret redaction)
7. `change-rename-ticket` (end-to-end change loop)

## Shared Metrics

Every run is compared across six metrics via `node v2/cli.ts compare`:

1. **Scorer Grade (`scripts/score.ts`)**: weighted score (0-100), verdict (`PASS`/`FAIL`), and per-check breakdown.
2. **Rule Coverage (`scripts/answer-key.ts compare`)**: statements linked and `full / partial / missing` on the 220 split checks (on `baseline-clean`).
3. **Automation Coverage**: `ready` cases that actually ran live (`N of M`).
4. **Precision & False Positives**: valid bug drafts vs. false bug drafts, plus catalog-free discovery count.
5. **Cross-Model Audit Catch Rate**: genuine source/spec/triage defects flagged by `auditor` before owner review.
6. **Efficiency & Resilience**: wall-clock duration, turns, tokens, API-equivalent USD, retry counts, and rate-limit recovery count.

## Fair-Comparison Rules

- **Budget accounting is explicit:** USD caps count only `api-capped`
  roles (a job skipped in a later execution still counts what it spent earlier), and role token caps count input, output, and cache-creation
  tokens but exclude `cacheReadTokens`. Caps are checked before and after each
  attempt; an in-flight attempt or already-started concurrent shard may exceed
  a cap by up to one attempt, and execution stops before the next attempt.

- **No scenario hints in the workspace:** v2 keeps scenario metadata, checkpoints, and job records in `<workspace>.control/` outside the agent working directory.
- **No `defect-catalog.md` for agents:** bug drafts describe expected behavior (cited source), observed symptom, and failing cases. Mapping to `bugs/registry.yaml` happens strictly inside `v2/export-bundle.ts` during evaluation, never inside agent inputs.
- **Same approval point:** during automated A/B runs, strategy approval uses `auto-accept` just like v1's `team-round.sh`.
