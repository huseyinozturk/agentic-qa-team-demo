# v2 case study: an agentic QA system with deterministic controls

> **Status note (12 Dec 2026).** This case study was written on 9 Dec 2026,
> before the December held-out series, and is kept as written then. The
> primary held-out series has since run (6 of 6 runs on frozen commit
> `e6ab0b0`); its measured values are in
> [eval-report-2026-12.md](eval-report-2026-12.md). The bracketed values below
> are the pre-run placeholders.

This case study follows the claim checklist in the roadmap. Every deterministic
statement names its source, commit, date and `n`; every statement that needs the
consolidated live run stays bracketed. No held-out result is claimed because no
held-out run has been executed. The pre-registered protocol is
[v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md), and its own results section says
the same thing.

## 7.1 Executive summary

> I designed and built an agentic QA system in which nine narrow model roles do
> the judgment and deterministic code does everything else: control flow, test
> execution, validation and evidence. On a seeded e-commerce test bench
> (`[M]` keyed planted bugs, keyed scenarios), it found `[N of M]` planted bugs
> in scenarios it was never tuned on, across `[3]` runs each, with `[F]` false
> bug drafts, at `[$X]` per verified test case. Before any test runs, a static
> check maps every check item of a test case to an assertion; a bug-kill matrix
> shows the generated suite catches `[K%]` of seeded bugs. Agents run in
> per-job kernel sandboxes with no shell and no network except the local broker
> and the model provider; the macOS escape suite passes, and the same contract
> suite is the acceptance gate for the Linux bwrap and container backends.
> Sharding the cross-model audit is designed to cut its context from a
> 605,619-token final turn (`3.83M` cumulative tokens) in one session to
> `[measured in consolidated live run]` per shard.
> It is intended to keep every pipeline role on a subscription window; all
> nine roles are `subscription`, so the cross-family auditor
> (`opencode-go/gpt-6-luna` in `v2/roles.yaml`) bills no API cash, and the only
> paid cash of the series is the pre-registered judge and optional exploratory
> auditor budget inside the owner-approved USD 10 ceiling; that outcome is not
> yet measured.

The honest reading: the design and the deterministic controls are built and
tested. The held-out numbers are not. The brackets are not placeholders for
estimates; they are the exact fields the consolidated live run will fill.

## 7.2 The three highlights, worded so they survive scrutiny

### Context optimization

**Say:** "A single auditor session grew from 2.5k to 605,619 tokens in 15 turns
and used up a 5-hour subscription window without finishing. File forensics on
the 2,228 KB mapping file showed that only 10.8% of it was substance; the rest
was repeated context lines and JSON formatting. I sharded the audit by business
area over compact Markdown tables measured at 13–60 KB per shard."

**Do not say:** "an order-of-magnitude reduction is established." The per-shard
peak is `[measured in consolidated live run]`. The 605,619-token monolithic
baseline and the 10.8% substance figure are measured and recorded in
[v2/LESSONS-LEARNED.md](../v2/LESSONS-LEARNED.md) section 5. The reduction is a
design expectation until the sharded peak is measured on a run.

### Kernel sandbox

**Say:** "Each job runs in a kernel-enforced jail, and escape tests check it. My
own threat model found that test code written by the agents ran inside the jail
that held the model credential, with the network open. I moved execution to a
broker outside the jail and removed shell access from every role."

The controls are structural: no role has Bash; every role's generated
permission config denies `skill`, `task` and `webfetch`; the agent jail reaches
only loopback and the egress proxy; the broker runs specs in a second,
credential-free runner jail. macOS uses Seatbelt; Linux has bwrap and container
backends. The contract suite is
[v2/test/jail-contract.test.ts](../v2/test/jail-contract.test.ts) and the agent
escape suite is [v2/test/jail-escape.test.ts](../v2/test/jail-escape.test.ts).

**Do not say:** "fully isolated." The egress proxy depends on the runtime
honoring `HTTPS_PROXY`; the residual risk is written down in the roadmap, and
the Linux backends are exercised by a separate CI lane rather than by the local
macOS run.

### Requirement-to-assertion traceability

**Say:** "Every PRD statement is split into parts and rules, and code rejects a
testable part left without a rule. Before anything runs, an AST check proves
that every check item has an assertion carrying its id and, where the case
states a value, that value. A kill matrix checks that those assertions fail
when a seeded bug is switched on. One generated document shows the chain for
every statement."

The chain is: PRD statement → `statement_parts` → atomic `rules` → `cases` →
`steps[].items[]` with `expected_kind` / `expected_value` → AST assertion →
kill matrix → `work/prd-analysis.md`. The document is rendered by
[v2/prd-analysis.ts](../v2/prd-analysis.ts).

**Do not say:** that it "proves test quality." Mapping proves that assertions
exist and carry the right id and value; the kill matrix proves they are
sensitive when it is run on that suite. Neither proves that the case is right.
Case validity needs the calibrated analyst evaluation and the answer key. That
is a different measurement and it is still pending.

## 7.3 Verified Claims Table

Every row carries the four checklist fields: the exact fact with its source,
commit or run id, date and `n`; whether it is measured or pending; what it does
not prove; and a reproducing command. `Measured (deterministic)` means the value
comes from code or a test that makes no model call. `Measured (earlier live
run)` marks the one figure taken from a live run before this plan kept run ids.
`Pending (consolidated live run)` means the field is defined but has no measured
value yet, so it has no run id. The deterministic rows were checked on 9 Dec
2026 against the `v2/` code of commit `e92298a`; the Day 16 change adds only
documents and their test.

| Claim | Source, commit or run, date, n | Status | What it does not prove | Reproduce |
| --- | --- | --- | --- | --- |
| Nine role contracts, including `repair-proposer`, are generated from one manifest. | [v2/roles.yaml](../v2/roles.yaml), [v2/CONTRACTS.md](../v2/CONTRACTS.md); commit `e92298a`; 9 Dec 2026; `n = 9` roles. | Measured (deterministic) | Does not prove prompt quality, model behaviour or gate outcomes. | `node v2/contracts.ts --check` |
| Every role denies `skill`, `task` and `webfetch`; no role has Bash. | [v2/roles.ts](../v2/roles.ts), [v2/test/jail-escape.test.ts](../v2/test/jail-escape.test.ts); commit `e92298a`; 9 Dec 2026; `n = 9` roles. | Measured (deterministic) | Does not prove a model will not try another route, and does not prove Linux parity by itself. | `node --test v2/test/jail-escape.test.ts` |
| The jail contract suite runs the same probes on Seatbelt, bwrap and container; the local macOS run passes with the Linux cases skipped. | [v2/adapters/jail-contract.ts](../v2/adapters/jail-contract.ts), [v2/test/jail-contract.test.ts](../v2/test/jail-contract.test.ts); commit `e92298a`; 9 Dec 2026; `n = 3` backends, 8 Linux-backend tests skipped on macOS. | Measured (deterministic) on macOS; Pending (consolidated live run) on Linux | Does not prove an unprobed escape is impossible, and does not prove the egress proxy is honoured by every runtime. | `node --test v2/test/jail-contract.test.ts` |
| The AST mapper has 8 blocking rule kinds and 1 flag (`soft-assertion`); all 15 repository web specs produce zero findings and agree with the legacy scanner. | [v2/orchestrator/mapping-ast.ts](../v2/orchestrator/mapping-ast.ts), [v2/test/day7-ast-mapping.test.ts](../v2/test/day7-ast-mapping.test.ts); commit `e92298a`; 9 Dec 2026; `n = 15` specs. | Measured (deterministic) | Does not prove case validity or that a generated suite kills a seeded bug. | `node --test v2/test/day7-ast-mapping.test.ts` |
| Repair packets are capped at 48,000 bytes by default, and proposals pass five deterministic check groups before the owner sees them; tests show no spec change before approval. | [v2/orchestrator/repair.ts](../v2/orchestrator/repair.ts), [v2/test/day10-repair-fresh-triage.test.ts](../v2/test/day10-repair-fresh-triage.test.ts), [v2/test/day11-repair-prompt-packet-cap.test.ts](../v2/test/day11-repair-prompt-packet-cap.test.ts); commit `e92298a`; 9 Dec 2026; `n = 5` check groups. | Measured (deterministic) | Does not prove live locator proposals are correct, and the kill-guard is `not-applicable` without an existing matrix. | `node --test v2/test/day10-repair-fresh-triage.test.ts v2/test/day11-repair-prompt-packet-cap.test.ts` |
| The auditor evaluation defines 12 planted defects: 4 kinds, 3 of each, on 3 pre-selected shards. | [v2/evals/audit-defects/defects.ts](../v2/evals/audit-defects/defects.ts), [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md) section 6.3; commit `e92298a`; 9 Dec 2026; `n = 12` defects. | Measured (deterministic) code; Pending (consolidated live run) for recall and precision | Does not prove the auditor finds them; the live harness has not run. | `node --test v2/test/day13-judges-calibration.test.ts` |
| The judge gate requires Cohen's kappa of at least 0.6 on at least 60 keyed items, temperature 0, and a judge family different from the producer's; the `$0` plan path makes zero live judge calls. | [v2/evals/calibrate.ts](../v2/evals/calibrate.ts), [v2/evals/judge.ts](../v2/evals/judge.ts); commit `e92298a`; 9 Dec 2026; `n = 60` keyed items required, `n = 0` live calls. | Measured (deterministic) code; Pending (consolidated live run) for kappa | Does not prove the judge agrees with the human key. | `node --test v2/test/day13-judges-calibration.test.ts`; the plan-only CLI is `node v2/evals/calibrate.ts --key <keyed-items.json> --judge-model anthropic/claude-sonnet-5-5 --judge-family anthropic --producer-family deepseek --plan` |
| Archive redaction covers prompts, outputs, tool traces and copied specs; the full no-model suite reports 0 fail and 0 `todo`. | [v2/orchestrator/archive.ts](../v2/orchestrator/archive.ts), [v2/test/jail-escape.test.ts](../v2/test/jail-escape.test.ts), [scripts/ci.sh](../scripts/ci.sh); commit `e92298a` plus the Day 16 documents; 9 Dec 2026; `n = 1` full CI run on macOS, whose only skips are the 8 Linux-backend cases. | Measured (deterministic) | Does not prove every secret format is known; redaction is pattern-based. | `./scripts/ci.sh` |
| The run report and PRD analysis are written before the verify stamp, so the stamp covers the documents the owner receives. | [v2/orchestrator/engine.ts](../v2/orchestrator/engine.ts), [v2/report.ts](../v2/report.ts), [v2/prd-analysis.ts](../v2/prd-analysis.ts); commit `e92298a`; 9 Dec 2026; `n = 2` documents. | Measured (deterministic) | Does not prove the run's cases are correct or complete. | `node --test v2/test/day12-reports-audit-gate.test.ts` |
| Held-out bugs found `[N of M]`, false bug drafts `[F]` and cost per verified case `[$X]` are not measured. | [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md) section 8; no run id (pending); 9 Dec 2026; `n = 0` held-out runs. | Pending (consolidated live run) | There is no held-out evidence in this repository. | `node v2/cli.ts score --workspace <measured-workspace>` for `[N of M]` and `[F]`; `node v2/cli.ts report --workspace <measured-workspace>` for `[$X]` |
| The bug-kill matrix percentage `[K%]` on held-out suites is not measured; the harness and the clean-run rule exist. | [v2/evals/kill-matrix.ts](../v2/evals/kill-matrix.ts), [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md) section 4 (metric 5) and section 5; no run id (pending); 9 Dec 2026; `n = 0` held-out matrices. | Pending (consolidated live run) | A clean matrix on one suite does not generalize to another surface or scenario. | `node v2/evals/kill-matrix.ts --workspace <measured-workspace> --surfaces be,web --repeat-clean 3` |
| The per-shard auditor peak is `[measured in consolidated live run]`; the 605,619-token monolithic baseline and the 10.8% substance figure are recorded. `auditorPeakShardTokens` counts one attempt's cumulative tokens, including `cacheReadTokens`, so its monolithic comparison is the `3.83M` cumulative tokens of that session; 605,619 is the final-turn context window. | [v2/LESSONS-LEARNED.md](../v2/LESSONS-LEARNED.md) section 5, [v2/report.ts](../v2/report.ts); committed in `9175237` on 4 Dec 2026, run id not retained in this repository; `n = 1` seven-area run. | Measured (earlier live run) for the baseline; Pending (consolidated live run) for the per-shard peak | The baseline does not prove the sharded run is smaller; that is what the pending measurement is for. A cumulative shard count is not comparable with the 605,619 final-turn window. | `node v2/cli.ts report --workspace <measured-workspace> --json` (field `auditorPeakShardTokens`) |
| Auditor recall and precision on the 12 planted defects, and Cohen's kappa on the live judge, are `[measured in consolidated live run]`. | [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md) sections 6.2 and 6.3; no run id (pending); 9 Dec 2026; `n = 0` live evaluation runs. | Pending (consolidated live run) | The deterministic fixtures prove the harness, not the model's recall, precision or agreement. | `node --test v2/test/day13-judges-calibration.test.ts`; the auditor harness has no standalone CLI (protocol section 6.3) |

## 7.4 Questions a VP of Engineering or Head of QA will ask

| # | Question | Evidence |
| ---: | --- | --- |
| 1 | Why not one agent that does everything? | [v2/LESSONS-LEARNED.md](../v2/LESSONS-LEARNED.md) section 1; the stage sequence in [v2/orchestrator/engine.ts](../v2/orchestrator/engine.ts); the nine contracts in [v2/CONTRACTS.md](../v2/CONTRACTS.md). |
| 2 | How do you know the generated tests test anything? | The AST rules in [v2/orchestrator/mapping-ast.ts](../v2/orchestrator/mapping-ast.ts) prove id-carrying assertions and expected values; [v2/evals/kill-matrix.ts](../v2/evals/kill-matrix.ts) proves sensitivity when run. The held-out kill rate is `[K%]`, pending. |
| 3 | How do you evaluate a non-deterministic system? | [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md): held-out split, minimum `n = 3`, pass@k and pass^k, and Cohen's kappa for judges. No held-out run has executed. |
| 4 | What stops an injected product description from leaking a credential? | [v2/THREAT-MODEL.md](../v2/THREAT-MODEL.md), the broker boundary in [v2/broker/server.ts](../v2/broker/server.ts), the runner jail in [v2/test/jail-contract.test.ts](../v2/test/jail-contract.test.ts), and the agent escape suite in [v2/test/jail-escape.test.ts](../v2/test/jail-escape.test.ts). |
| 5 | Does the team change tests until they pass? | No. App failures go to development as bugs. Only settled `selector` or `test` failures become proposals; [v2/orchestrator/repair.ts](../v2/orchestrator/repair.ts) checks them and [v2/cli.ts](../v2/cli.ts) `decide` applies only an owner-approved proposal after `before_sha256` verification. Live `change-rename-chat` and `missing-testids` validation is pending the consolidated run. |
| 6 | What does a run cost, and how is it capped? | The `budget:` block in [v2/roles.yaml](../v2/roles.yaml); [v2/report.ts](../v2/report.ts) reports per-job cost and unit costs; the cap logic is in [v2/orchestrator/engine.ts](../v2/orchestrator/engine.ts). The held-out cost per verified case is `[$X]`, pending. |
| 7 | How do you know every requirement is tested? | [v2/prd-analysis.ts](../v2/prd-analysis.ts) renders the statement → parts → rules → cases → check items → assertion → last result chain as `work/prd-analysis.md`; `checkAreaCasesGate` in [v2/orchestrator/gates.ts](../v2/orchestrator/gates.ts), with the schema in [v2/schemas.ts](../v2/schemas.ts), rejects a testable part without a rule. It does not prove the case is valid; that is the calibrated analyst evaluation and the answer key. |
| 8 | How would the team connect to our Jira and Slack? | [v2/CONNECTORS.md](../v2/CONNECTORS.md): five read-only MCP connectors, tracker and chat reads by the orchestrator only, and the steps for moving to a real company. There is no write connector: findings stay drafts in the Decision Inbox ([v2/inbox.ts](../v2/inbox.ts)) until the owner decides, and a Jira or Slack write-back adapter is out of scope for this plan. |
| 9 | What failed? | The limits in [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md) section 8, the honest limitations in [v2/BASELINE.md](../v2/BASELINE.md), and the decision records in [docs/adr/](adr/). The Linux backend run, the live held-out runs and the Phase 2 adapter extraction are open. |

The metrics a VP reads first are cost per verified case, bugs found and false bug
rate on held-out scenarios, escape count, and human decisions per run. Only the
escape count is measured today: zero escapes in the macOS jail suites. Human
decisions per run are counted by code (`node v2/cli.ts inbox --workspace <dir>
--json`), but no held-out run exists to count them on; the held-out cost, bug
and false-draft numbers are `[measured in consolidated live run]`.
