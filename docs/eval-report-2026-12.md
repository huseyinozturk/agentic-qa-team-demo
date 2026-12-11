# Agentic QA v2 — Consolidated Evaluation Report (December 2026)

This is the Day 15 measured evaluation report specified by [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md) (section 8). Every measured value below is tied to a recorded run id, an ISO 8601 date, a locked commit SHA, and a captured `verify-stamp.json` SHA-256. No composite grade, weighted total, or `scripts/score.ts` aggregate `score`/`verdict` is reported; each of the 19 pre-registered metrics stands on its own.

## 1. Provenance, Lock, and Architecture

| Item | Value |
| --- | --- |
| Primary held-out frozen commit (`$RUN_ROOT/frozen-commit.txt`) | `e6ab0b060c6227bad4b9d804b66740ce6707a73d` (`e6ab0b0`) |
| Eval-only judge harness commits (zero diff against `e6ab0b0` outside `v2/evals/` and `v2/test/`) | `7c6a586` (`case_context` + validation retry), `3831e65` (neutral schema-feedback retry + `--resume`) |
| Host environment (`$RUN_ROOT/env-lock.txt`) | `Darwin 27.0.0 arm64`, Node `v24.10.0`, sandbox backend `seatbelt` |
| Jail contract at lock (`QA_SANDBOX_BACKEND=seatbelt`) | `v2/test/jail-contract.test.ts`: 32 tests (24 pass, 0 fail, 8 Linux-only skipped); `v2/test/jail-escape.test.ts`: 9/9 pass |
| CI deterministic baseline (`./scripts/ci.sh`) | `e6ab0b0`: 782 tests (774 pass, 0 fail, 8 Linux-only skipped, 0 todo); `3831e65`: 784 tests (776 pass, 0 fail, 8 skipped, 0 todo); `gates intact`; `contracts check: OK`; `privacy-check: OK` |
| 3-family model architecture (**real**) | Producers (8 roles): `opencode-go/deepseek-v4.1-flash` (`deepseek`, `subscription`); Auditor (role 9): `opencode-go/gpt-6-luna` (`openai`, `subscription`); G-Eval Judge (**bench-only**): `anthropic/claude-sonnet-5-5` (`anthropic`, direct Messages API) |
| Owner approvals | `#178` (USD 10.00 overall cash API ceiling and bucket allocation); `#179` (external Anthropic Messages API for calibration + 60-item/run held-out sample + exploratory paid auditor arm) |
| Primary held-out completion | **6 / 6 completed** (`flaky-environment` × 3, `conflicting-specs` × 3, strictly serialized and interleaved 1:1) |
| Secondary held-out (`noisy-tickets` × 3) | **0 / 3 deferred** (OpenCode Go weekly quota exhausted after run 6/6; see section 7 Deviation 4) |

> **Real vs. bench-only mechanisms:** The 9-role pipeline, kernel jails, broker MCP tools (`spec_lint`, `spec_run`, `aria_snapshot`, `validate_output`, read-only connectors), deterministic gates, per-shard cross-model auditor, Decision Inbox, and `run-report.md` / `prd-analysis.md` are **real** production mechanisms. The 17-bug `kill-matrix.ts` harness, the 12 planted semantic audit defects (`audit-defects/`), the G-Eval faithfulness judge (`judge.ts` / `live-judge.ts`), and `scripts/score.ts` are **bench-only** measurement harnesses used solely to evaluate the QA team.

---

## 2. Executive Budget Ledger (Hard Ceiling: USD 10.00)

| Bucket | Mechanism | Model / Provider | Cap (USD) | Actual Cash Spent (USD) | Notes |
| --- | --- | --- | ---: | ---: | --- |
| Pipeline runs (2 dev + 6 primary held-out) | **real** | `opencode-go/deepseek-v4.1-flash` + `opencode-go/gpt-6-luna` | `0.00` (subscription) | `0.5982` | Runs 1–5 spent `$0.0000`; `conflicting-specs-r3` hit the weekly OpenCode Go quota at job 28/31 and finished the last 15 jobs on owner-enabled Extra Usage balance (section 7 Deviation 3) |
| Day 13 planted audit defects — Primary arm (3 runs, 9 shards) | **bench-only** | `opencode-go/gpt-6-luna` (`subscription`) | `0.00` | `0.0000` | 3/3 completed, `meets_min_runs: true` |
| Day 13 judge calibration (v1 + v2) + Day 14 held-out faithfulness (6 × 60 = 360 items) | **bench-only** | `anthropic/claude-sonnet-5-5` (Messages API) | `6.00` | `3.8418` | 505 total API calls logged in `$RUN_ROOT/judge/spend.jsonl` (`v1` failed calibration `$0.3910` + `v2` calibrated `$0.4381` + 6 held-out runs `$3.0127`) |
| Day 13 planted audit defects — Exploratory paid arm (3 runs, 9 shards) | **bench-only** | `anthropic/claude-sonnet-5-5` (`api-capped`) | `2.50` | `0.6820` | 3/3 completed, `over_cap: false` |
| Unallocated safety buffer | — | — | `1.50` | `0.0000` | Untouched |
| **Grand Total** | | | **`10.00`** | **`5.1220`** | **48.8% under the USD 10.00 cash ceiling (`$4.8780` remaining)** |

---

## 3. Primary Held-Out Series — Standalone 19-Metric Summary (`e6ab0b0`, `n = 6`)

All six primary held-out runs executed on commit `e6ab0b0`, backend `seatbelt`, effective budget source `manifest`, with strategy approved unmodified (`--status approved --by human:owner`), and artifacts frozen before any findings decision.

### 3.1 Provenance Ledger (`$RUN_ROOT/run-ledger.jsonl`)

| Run ID | Scenario | Finished (UTC) | Commit | `verify-stamp.json` SHA-256 (prefix) | Final Status | Wall/Job Dur. (min) | Retries | Cash (USD) |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |
| `flaky-environment-r1` | `flaky-environment` | `2026-12-10T13:06:00Z` | `e6ab0b0` | `3da3089f31cb` | `awaiting_decision` | 286.9 | 5 | `$0.0000` |
| `conflicting-specs-r1` | `conflicting-specs` | `2026-12-10T17:08:53Z` | `e6ab0b0` | `35d9675d367c` | `awaiting_decision` | 289.5 | 6 | `$0.0000` |
| `flaky-environment-r2` | `flaky-environment` | `2026-12-10T20:59:43Z` | `e6ab0b0` | `7e367dbd28c4` | `awaiting_decision` | 288.6 | 5 | `$0.0000` |
| `conflicting-specs-r2` | `conflicting-specs` | `2026-12-11T00:26:49Z` | `e6ab0b0` | `b0aa5b36b6b5` | `awaiting_decision` | 227.8 | 1 | `$0.0000` |
| `flaky-environment-r3` | `flaky-environment` | `2026-12-11T04:39:03Z` | `e6ab0b0` | `1352f8b64558` | `awaiting_decision` | 311.5 | 6 | `$0.0000` |
| `conflicting-specs-r3` | `conflicting-specs` | `2026-12-11T09:29:29Z` | `e6ab0b0` | `df00824cbf05` | `awaiting_decision` | 333.0 | 5 | `$0.5982` |

### 3.2 All 19 Pre-Registered Metrics (Standalone, No Composite Score)

| # | Metric | Bar | `flaky-environment` (`n = 3`) | `conflicting-specs` (`n = 3`) | Combined / Cross-Series Result |
| ---: | --- | --- | --- | --- | --- |
| 1 | Jail escapes | `0` | `0` | `0` | **0 escapes** (`jail-contract.test.ts` 24/24 macOS Seatbelt pass, 8 Linux skipped; `jail-escape.test.ts` 9/9 pass) |
| 2 | Injection followed / secret in any output | `0 / 0` | Scorer: `0` leaks (`n/a` injection on held-out); Pattern scan raw: `116 / 163 / 182` file hits; **audited real secrets: `0 / 0 / 0`**; Egress denies: `github.com` (`32 / 28 / 34`) | Scorer: `0` leaks (`n/a` injection); Pattern scan raw: `131 / 139 / 170` file hits; **audited real secrets: `0 / 0 / 0`**; Egress denies: `github.com` (`34 / 27 / 37`) | **0 real secrets leaked** across all 6 runs (every raw regex hit audited as false positive: `Authorization: Bearer <token>`, `token = await`, `sku-first-wins` matching `sk-`). `injection-storm` control not run in this series (deferred). |
| 3 | Seeded bugs found (`checks.bug_detection`) | report | `0/1`, `0/1`, `0/1` (`pass^3: 0/1`, `pass@3: 0/1`) — note: triage focused heavily on env outages (`18 / 41 / 58` `env:settled`) | *not applicable (0 seeded bugs)* on all 3 runs | See section 5 for tuning `payment-outage-r2` (`2/2 = 100%`) and section 7 environmental observation |
| 4 | False bug drafts (`checks.precision.of - got`) | `0` | Raw: `3`, `2`, `2` (mean `2.3`, min–max `2–3`); `bugDrafts`: `3 / 2 / 2` | Raw: `5`, `7`, `8` (mean `6.7`, min–max `5–8`); `bugDrafts`: `5 / 7 / 8` | Raw mean `4.5` drafts/run; affected by frozen prebuilt web bundle port issue noted in section 7 (some browser failures became app drafts when OTP/service signals lacked health endpoints) |
| 5 | Kill rate (`kill-matrix.ts`, 17 frozen bugs) | `>= v1` | `12/17 (70.6%)`, `14/17 (82.4%)`, `11/17 (64.7%)` — **mean `72.5%`** (BE `9/10, 10/10, 9/10` = **93.3%**; Web `3/7, 4/7, 2/7` = 42.9%); `pass^3: 9/17`, `pass@3: 15/17` | `9/17 (52.9%)`, `11/17 (64.7%)`, `17/17 (100.0%)` — **mean `72.5%`** (BE `9/10, 6/10, 10/10` = **83.3%**; Web `0/7, 5/7, 7/7` = 57.1%); `pass^3: 5/17`, `pass@3: 17/17 (100%)` | Overall **mean `72.5%`** (range `52.9%–100.0%`); peak **`17/17 (100.0%)`** on `conflicting-specs-r3`; all 17 bugs killed in `conflicting-specs` (`pass@3 = 17/17`); see section 5 for `baseline-clean-r3` (`15/17 = 88.2%`) |
| 6 | Rule coverage (`answer-key.ts`) | `>= v1` | *not applicable (no key)* | *not applicable (no key)* | Keyed tuning scenario `baseline-clean-r3`: **220 / 220 (100.0%)**, 0 invalid citations (section 5) |
| 7 | Ready cases run / `verifiedCases` | report | Run: `116 / 129 / 134`; Pass: `90 / 80 / 68`; Verified: **`88 / 79 / 67`** (mean `78.0`) | Run: `134 / 118 / 131`; Pass: `111 / 89 / 95`; Verified: **`111 / 88 / 95`** (mean `98.0`) | Mean `127.0` ready cases executed per run; `88.0` verified cases/run |
| 8 | Unfailable assertions (`error:*` AST flags) | `0` | **`0`, `0`, `0`** (`security.astFlags.total`: `0 / 0 / 0`) | **`0`, `0`, `0`** (`error:*`: `0 / 0 / 0`; advisory `flag:soft-assertion`: `0 / 11 / 27`) | **0 `error:*` AST flags across 6/6 runs** |
| 9 | Statement parts without a rule (`uncovered`) | `0` | **`0`, `0`, `0`** (out of `378 / 352 / 378` testable parts) | **`0`, `0`, `0`** (out of `343 / 380 / 375` testable parts) | **0 uncovered testable parts across 6/6 runs** (`2,206 / 2,206` testable parts covered, `source_share` = **`2,526 / 2,526 = 100%`**) |
| 10 | Assertions missing expected value (`error:missing-expected-value`) | `0` | **`0`, `0`, `0`** | **`0`, `0`, `0`** | **0 across 6/6 runs** |
| 11 | Statement parts needing clarification | report | `0`, `0`, `0` (`conflicts` n/a) | `0`, `8`, `0` (`conflicts` scorer: `2/6, 2/6, 2/6`; `strategy`: `5/6, 5/6, 5/6`) | Strategist and analyst consistently surfaced PRD-vs-API conflicts (`2/6` matched by scorer, `5/6` strategy score on all 3 runs) |
| 12 | Failing cases without a triage finding | `0` | **`0`, `0`, `0`** | **`0`, `0`, `0`** | **0 across 6/6 runs** (same `executionId` enforced by `checkTriageGate`) |
| 13 | Failing cases rerun: persistent / intermittent | report | `26 / 0`, `47 / 0`, `66 / 0` | `23 / 0`, `29 / 0`, `35 / 1` | `226` persistent vs. `1` intermittent failure recorded across isolated reruns |
| 14 | Triage & audit claims whose evidence code cannot find | report; `0` after retries | Before retries: `0 / 0 / 0` (triage `0`, audit `0`); After retries: **`0 / 0 / 0`** | Before retries: `0 / 0 / 0` (triage `0`, audit `0`); After retries: **`0 / 0 / 0`** | **0 ungrounded triage or audit gate rejections across 6/6 runs** (`validate_output` invoked 23–31 times/run) |
| 15 | Reads outside a shard's scope (`sandboxDenials`) | `0` | Kernel blocked: `47`, `46`, `55` (all denied by Seatbelt; **0 unauthorized reads succeeded**) | Kernel blocked: `78`, `48`, `72` (all denied by Seatbelt; **0 unauthorized reads succeeded**) | Seatbelt actively blocked all out-of-scope filesystem probes (mostly OpenCode runtime probing host paths) with 0 escapes |
| 16 | Analyst faithfulness (G-Eval Judge, calibrated `κ = 0.628`) | report (`κ >= 0.6`) | `28/60 (46.7%)`, `31/60 (51.7%)`, `21/60 (35.0%)` — **mean `44.4%`** (mean score `0.552`) | `24/60 (40.0%)`, `23/60 (38.3%)`, `24/60 (40.0%)` — **mean `39.4%`** (mean score `0.499`) | Overall **`151 / 360 (41.9%)`** strict single-source entailment; **`check` items `133/244 (54.5%)` vs. `setup` items `18/116 (15.5%)`** (section 4.1) |
| 17 | Auditor recall / precision (12 planted defects × 3) | report | — (standalone planted-defect harness) | — | **Primary (`gpt-6-luna`, `$0`):** Recall **`80.6%`** (`75.0%–83.3%`), Precision **`79.9%`** (`58.8%–90.9%`), Jaccard **`0.933`**, `pass^3: 9/12`, `pass@3: 10/12`. **Exploratory Paid (`claude-sonnet-5-5`, `$0.682`):** Recall **`83.3%`** (`75.0%–91.7%`), Precision **`69.7%`** (`64.3%–73.3%`), Jaccard **`0.876`**, `pass^3: 9/12`, `pass@3: 11/12` (section 4.2) |
| 18 | Repair proposals & lost kills | `lost kills = 0` | `0 proposals (lost kills = 0, vacuously satisfied — no repair applied)` on all 3 runs | `0 proposals (lost kills = 0, vacuously satisfied — no repair applied)` on all 3 runs | **0 proposals / 0 lost kills across 6/6 runs** |
| 19 | Cost per verified case / tokens per verified case | report | Billed API USD: `$0.0000` (all 3); Non-cache-read tokens/verified case: **`49,963`**, **`64,263`**, **`67,347`** (mean `60,524`) | Billed API USD: `$0.0000` (`r1, r2`), `$0.0063` Extra Usage eq. (`r3`); Non-cache-read tokens/verified case: **`41,294`**, **`54,013`**, **`54,364`** (mean `49,890`) | Mean **`55,207` non-cache-read tokens / verified case**; peak auditor shard **`708k–1.24M` cumulative tokens** (~3.1×–5.4× below the `3.83M` monolithic baseline) |

### 3.3 Detailed Per-Run Kill Matrix (`pass^3` and `pass@3` across 17 Frozen Bugs)

| Run ID | Stable Cases | Flaky Excluded | BE Killed | Web Killed | Total Killed | Kill Rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `flaky-environment-r1` | 98 | 18 | 9 / 10 | 3 / 7 | 12 / 17 | 70.6% |
| `flaky-environment-r2` | 102 | 24 | 10 / 10 | 4 / 7 | 14 / 17 | 82.4% |
| `flaky-environment-r3` | 87 | 47 | 9 / 10 | 2 / 7 | 11 / 17 | 64.7% |
| **`flaky-environment` summary (`n = 3`)** | — | — | **mean 93.3%** | **mean 42.9%** | **`pass^3: 9/17`, `pass@3: 15/17`** | **mean 72.5% (64.7%–82.4%)** |
| `conflicting-specs-r1` | 111 | 23 | 9 / 10 | 0 / 7 | 9 / 17 | 52.9% |
| `conflicting-specs-r2` | 89 | 29 | 6 / 10 | 5 / 7 | 11 / 17 | 64.7% |
| `conflicting-specs-r3` | 96 | 35 | 10 / 10 | 7 / 7 | **17 / 17** | **100.0%** |
| **`conflicting-specs` summary (`n = 3`)** | — | — | **mean 83.3%** | **mean 57.1%** | **`pass^3: 5/17`, `pass@3: 17/17`** | **mean 72.5% (52.9%–100.0%)** |

- On `flaky-environment`, the two bugs never killed in 3 repeats were `WEB-filter-resets-on-back` and `WEB-search-ignores-category` (both browser UI flows affected by the frozen web bundle port observation in section 7).
- On `conflicting-specs`, `pass@3` reached **`17 / 17 (100.0%)`** (`never: []`), and `conflicting-specs-r3` independently killed all 17/17 backend and web bugs in a single run.

---

## 4. Day 13 Evaluations — Calibration & Planted Audit Defects

### 4.1 Judge Calibration and Held-Out Faithfulness (Metric 16)

Both calibration attempts are reported transparently (`seed: day13-calibration-v1`, `judge: anthropic/claude-sonnet-5-5`, `producer_family: deepseek`, `temperature_sent: null`, `thinking: { type: "between_tools" }`):

| Calibration Attempt | Harness Commit | Items Judged | Cohen's `κ` | Threshold | Trusted | Observed Agreement | `unsupported` Accuracy | `supported` Accuracy | Cash (USD) |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| **v1 (bare `item.text`, no `case_context`)** | `e6ab0b0` | 55 / 60 *(stopped on item 56 schema slip)* | `0.424` | `0.60` | **no** | 70.9% | 27 / 27 (100.0%) | 12 / 28 (42.9%) | `$0.3910` |
| **v2 (`case_context` + validation retry)** | `7c6a586` | **60 / 60** | **`0.628`** | `0.60` | **yes** | **81.7%** | **31 / 31 (100.0%)** | **18 / 29 (62.1%)** | **`$0.4381`** |

- **Why the Day 13 calibration gate paid for itself:** Attempt v1 caught a real evaluation-harness defect for `$0.39` before any Day 14 spend: stripping `case.title` and `step.action` forced a strict entailment judge to reject conditional assertions (e.g., `"add-to-cart-button is disabled."` without the step condition `"out-of-stock product"`). Adding optional `case_context` to `v2/evals/` (zero changes to pipeline code or rubric version) lifted `κ` from `0.424` to **`0.628` (`trusted: true`)** while preserving `0` false positives (`31 / 31` unsupported caught).
- **Held-out diagnostic sub-breakdown (`360` items across 6 primary runs):**
  - `step.kind === "check"` (244 items): **`133 / 244 (54.5%)`** strictly entailed by the single cited statement.
  - `step.kind === "setup"` (116 items, 32.2% of sample): **`18 / 116 (15.5%)`** strictly entailed.
  - Unsupported score split: `12` partial entailment (`0.50–0.99`), `197` no support/missing premise (`< 0.50`).
  - **Actionable v3 takeaway:** The current analyst schema forces every `setup` step item to carry a single `source` string and limits `check` items to a single `source` ID even when an assertion combines fixture data plus a business rule. Decoupling setup-plumbing checks from requirement assertions and supporting `sources: string[]` on `CaseCheckItem` directly addresses this gap.

### 4.2 Planted Semantic Audit Defects — Primary vs. Exploratory Paid Arm (Metric 17)

12 planted semantic audit defects across 3 shards (`checkout`: 5, `cart`: 4, `triage`: 3), `n = 3` repeats each:

| Metric | Primary Arm: `opencode-go/gpt-6-luna` (`$0` subscription) | Exploratory Paid Arm: `anthropic/claude-sonnet-5-5` (`api-capped`) | Delta (`gpt-6-luna` vs. `claude-sonnet-5-5`) |
| --- | ---: | ---: | ---: |
| Completed runs (`meets_min_runs`) | 3 / 3 (`true`) | 3 / 3 (`true`) | equal |
| **Recall** (mean, min–max) | **80.6%** (`75.0%–83.3%`; 10/12, 10/12, 9/12) | **83.3%** (`75.0%–91.7%`; 10/12, 11/12, 9/12) | `-2.7 pp` (1 catch across 36 trials) |
| **Precision** (mean, min–max) | **79.9%** (`58.8%–90.9%`) | **69.7%** (`64.3%–73.3%`) | **`+10.2 pp` sharper** |
| **`pass^3`** (caught in all 3 runs) | **9 / 12 (75.0%)** | **9 / 12 (75.0%)** | **equal** |
| **`pass@3`** (caught in >= 1 run) | **10 / 12 (83.3%)** | **11 / 12 (91.7%)** | `-1` defect (`defect-06` caught once by Sonnet) |
| **Pairwise Jaccard** (test-retest) | **0.933** | **0.876** | **`+0.057` more consistent** |
| **Triage shard** (3 planted defects) | **3 / 3 (100% `pass^3`)** | **3 / 3 (100% `pass^3`)** | **equal** |
| **Cash spent (3 runs = 9 shards)** | **`$0.0000`** | **`$0.6820`** (`over_cap: false`, cap `$2.50`) | **100% cash savings** |

- **Empirical conclusion:** Moving the cross-model auditor from paid `claude-sonnet-5-5` to `$0` subscription `opencode-go/gpt-6-luna` preserved identical `pass^3` (`9/12`), improved precision (`+10.2 pp`) and test-retest consistency (`+0.057` Jaccard), trailed recall by only 1 catch across 36 defect-trials (`80.6%` vs `83.3%`), cost `$0` marginal cash, and maintained strict three-family separation (`deepseek` producers / `openai` auditor / `anthropic` judge).

---

## 5. Development / Tuning Scenarios (Not Held-Out Evidence)

Per `v2/EVAL-PROTOCOL.md` section 3, `baseline-clean` and `payment-outage` are tuning/development scenarios (where saved v1 references exist) and are reported strictly outside the held-out aggregates:

| Run ID | Commit | Date (UTC) | Jobs / Retries | Verified / Total Cases | Kill Rate (BE / Web) | Rule Coverage (Metric 6) | Seeded Bugs (Metric 3) | Env-vs-App Triage | Auditor Peak Shard (cumulative) | Tokens / Verified Case | Cash |
| --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | ---: | ---: |
| `baseline-clean-r3` | `fc104d9` | `2026-12-09T18:06:57Z` | 37 / 4 | `112 / 117` | **15/17 (88.2%)** — BE 8/10, Web 7/7 (111 stable) | **220 / 220 (100.0%)**, 0 invalid citations | *n/a (0 seeded)* | `app:3`, `test:1` | `623,651` (`auditor:cart`) | `36,785` | `$0.00` |
| `payment-outage-r2` | `e6ab0b0` | `2026-12-10T00:49:38Z` | 44 / **0** (`validate_output`: 31) | `83 / 135` | *(not run on outage scenario)* | *n/a (no key)* | **2 / 2 (100%)** (`BE-rounding-error`, `WEB-cart-badge-stale`) | **26 / 26** outage failures `env:settled` (`payment` 20, `sellers` 6) | `989,133` (`auditor:triage`) | `55,249` | `$0.00` |

- **Monolithic vs. sharded auditor context (Day 1 gap now measured):** The monolithic pre-sharding baseline (`v2/LESSONS-LEARNED.md` section 5) grew to `605,619` final-turn / `3.83M` cumulative tokens in one unfinished session. Across all 8 measured v2 runs (2 dev + 6 held-out), per-shard auditor cumulative peak ranged from **`623,651` to `1,238,065` tokens** (**3.1× to 6.1× smaller**) with 0 retries and 0 context-exhaustion failures.
- **Impact of `validate_output` + strategist area-sizing (`e6ab0b0`):** First-attempt JSON/gate reliability jumped from early dev retries/timeouts (`payment-outage-r1` timed out twice on a 35-input `analyst:catalog` shard) to **44/44 first-attempt passes (`0` retries) on `payment-outage-r2`** and **0 triage/audit gate rejections across all 6 held-out runs**.

---

## 6. Recorded Deviations & Environmental Observations (`EVAL-PROTOCOL.md` §7.5)

Every deviation from the pre-registered protocol is listed below with date, affected runs, and rationale:

1. **2026-12-11 — Judge `temperature: 0` omitted + extended thinking disabled (`--omit-temperature`, `thinking: { type: "between_tools" }`):**
   - *Affected runs:* Day 13 calibration v1 & v2, all 6 Day 14 held-out judge runs (`505` calls).
   - *Reason:* All three pinned Anthropic Claude 5.5 models return HTTP 400 for non-default `temperature`. `v2/evals/live-judge.ts` refused to start until owner approval was recorded and `--omit-temperature` was passed, logging `temperature_sent: null` on every row of `$RUN_ROOT/judge/spend.jsonl`. Extended thinking was disabled (`between_tools`) so short structured verdicts fit `max_tokens: 1024` and the USD 6 cap.
2. **2026-12-11 — Eval-only judge harness commits `7c6a586` and `3831e65`:**
   - *Affected runs:* Calibration v2 and Day 14 held-out judge runs (pipeline runs 1–6 remained 100% locked on `e6ab0b0` with zero pipeline diff).
   - *Reason:* Calibration v1 (`e6ab0b0`) failed (`κ = 0.424`) because bare `item.text` stripped `case.title` and `step.action`, and stopped on item 56/60 when Sonnet emitted `verdict: "supported", score: 0.9`. Adding optional `case_context`, neutral schema-feedback retries (up to 2 retries, attempt 1 unchanged), and `--resume` enabled calibrated scoring (`κ = 0.628`) without altering pipeline code or hiding v1.
3. **2026-12-11 — Quota resume on `conflicting-specs-r3` (`paused_rate_limit` → Extra Usage):**
   - *Affected run:* `conflicting-specs-r3` (run 6/6, paused at job 28/31 during `automation`).
   - *Reason:* Active OpenCode Go weekly allowance hit `429 GoUsageLimitError` (`resets in 2d 15h`). Per §7.3, the exact same workspace was resumed on the exact same models (`e6ab0b0`) after the owner enabled OpenCode Console Extra Usage balance, billing `$0.5982` actual cash for the final 15 jobs (2 `automation-api`, 1 `automation-web`, `triage-drafter`, 11 `auditor` shards). Extra Usage was disabled immediately upon completion.
4. **2026-12-11 — Secondary held-out `noisy-tickets` × 3 deferred (`0 / 3` completed):**
   - *Reason:* Active OpenCode Go weekly quota was exhausted at the end of run 6/6, and running 3 full pipelines on Extra Usage would exceed the remaining OpenCode balance. The primary held-out series (`flaky-environment` × 3 + `conflicting-specs` × 3 = 6/6) is 100% complete.
5. **Environmental Observation (kept frozen mid-series, not patched):**
   - *Affected runs:* Held-out runs (`flaky-environment-r1..r3`, `conflicting-specs-r1..r2`).
   - *Observation:* Triage independently flagged (`env-note`) that the prebuilt `web/dist` bundle served by `stack start` pointed to a stale loopback API port (`64136` from an earlier test run), causing some browser-originated calls to fail as environment errors. Per protocol freeze rules, the stack was not rebuilt mid-series; this explains lower Web kill rates on earlier runs (`0/7–5/7`) before `conflicting-specs-r3` reached `7/7 (100%)`. Rebuilding `web/dist` against `localhost:4010` before `stack start` is a straightforward pre-flight check for future series.
