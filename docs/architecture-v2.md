# v2 architecture

This document answers three questions about v2: what does the model decide,
what does code decide, and what is still coupled to one test tool? The short answer is that nine narrow model
roles make judgement calls, deterministic code owns control flow, execution,
validation and evidence, and the current execution surface is Playwright.

The measured results and their limits are in
[the December 2026 evaluation report](eval-report-2026-12.md). The current deterministic baseline is
[v2/BASELINE.md](../v2/BASELINE.md). Decision records are in
[docs/adr/](adr/).

## 1. End-to-end pipeline

The nine roles never talk to each other directly. Every handoff is a file plus a
deterministic gate, and the orchestrator is the only component that advances a
stage.

```mermaid
flowchart TD
  W["Watcher: classify changed tickets and chat"] --> S["Strategist: business areas and test types"]
  S --> SG{"Owner strategy gate: Decision Inbox"}
  SG -->|approved| A["Analyst shards: statement parts to rules to cases"]
  A --> T1["Pre-flow Testability: missing test id verdict"]
  T1 --> AU["Automation API and Web shards: specs with 1-to-1 assertions"]
  AU --> EX["Stage 6 Execution: isolated reruns and evidence packets"]
  EX --> T2["Post-flow Testability: settle from the same execution"]
  T2 --> TR["Triage Drafter: findings and drafts"]
  TR --> RP["Repair Proposer: line-ranged proposals"]
  RP --> D3["D3 Checks: AST, locator rank, provenance, trial, kill-guard"]
  D3 --> AUD["Auditor shards: one area per shard plus triage"]
  AUD --> V["Verify Stamp: run report and PRD analysis"]
  V --> IN["Owner Inbox: approve, reject or edit"]
```

The owner gates are the strategy approval and the findings inbox. A repair
proposal reaches the same inbox only after the D3 checks stop or accept it; the
owner is never asked to approve an unchecked model edit. A repair proposal can
only be `approved` or `rejected`: `decide` in `v2/cli.ts` refuses `edited` for
it, so the owner cannot apply a hand-changed edit that the checks never saw.

## 2. Dual-jail security and the broker boundary

No role runs shell. No agent jail reaches an arbitrary host. Test execution
happens in a second, credential-free jail behind a host MCP broker. The broker
is the confused-deputy boundary: the agent asks for a typed tool call, and the
broker performs it outside the agent's jail.

```mermaid
flowchart LR
  subgraph AG["Agent jail: no shell, pinned reads and writes"]
    R["OpenCode role process: Read, Edit and Write tools only"]
  end
  P["Host egress proxy: provider host allowlist"]
  B["Host MCP broker qa-bench: spec_lint, spec_list, spec_run, aria_snapshot, validate_output and five read-only connectors"]
  subgraph RJ["Runner jail: no credential, loopback only"]
    PW["Playwright spec run: runner/src/cli.ts"]
  end
  ST["Local stack: web, API and service modes"]
  SB["SandboxBackend: macOS Seatbelt; Linux bwrap or container"]
  R -->|MCP tools over loopback| B
  R -->|HTTPS to provider hosts only| P
  P --> M["Model provider"]
  B -->|spawns in the second jail| PW
  PW -->|loopback or internal container network| ST
  SB -.->|enforces both jails| AG
  SB -.->|enforces both jails| RJ
```

Besides the four execution tools, the broker serves the read-only
`validate_output` gate tool and five read-only connectors (`source_get`,
`source_search`, `tracker_search`, `tracker_get_issue` and `chat_history`, in
`v2/broker/connectors.ts`); connector results carry an untrusted-data marker.
`validate_output` takes no arguments: it reads only the output path the
orchestrator pinned for the job and runs that role's deterministic gate, so an
agent gets the same gate result before it finishes without any way to choose a
path or change the gate's inputs.

The two jails have different jobs:

- **Agent jail.** A per-job Seatbelt profile on macOS, or the bwrap/container
  backend on Linux. It gets the job's workspace reads and writes, a private
  temporary directory and an isolated OpenCode home. It has no shell, no
  `skill`, `task` or `webfetch`, and an egress proxy that allows only provider
  hosts. The per-shard read scope is generated from `reads:`.
- **Runner jail.** The broker spawns Playwright here, both for spec runs and for
  the aria snapshot: `runAriaWorker` in `v2/broker/aria.ts` launches the
  Playwright worker `v2/broker/aria-worker.ts` inside this jail. It holds no model
  credential, writes only its own results, and reaches only loopback. On the
  Linux bwrap and container backends that means only the declared ports,
  through a UNIX-socket bridge, or an `--internal` stack network with no route
  out; Seatbelt on macOS allows any loopback port. A spec cannot read the
  agent's auth home or another job's temporary directory.

The backend chooser is
[v2/adapters/sandbox-backend.ts](../v2/adapters/sandbox-backend.ts); macOS
selects Seatbelt, while Linux selects a container runtime when one is available
and bwrap otherwise. The full `SandboxBackend` contract covers the agent and
runner jails on all three backends.

The contract suite (`v2/test/jail-contract.test.ts`) runs the same escape
attempts against each backend; a backend is accepted only when the whole suite
passes. The v2 escape suite (`v2/test/jail-escape.test.ts`) covers the agent
side on macOS Seatbelt: auth home, external TCP, shell removal, per-shard reads
and archive redaction. The threat model and its OWASP mapping are in
[v2/THREAT-MODEL.md](../v2/THREAT-MODEL.md).

## 3. Phase 2 architectural boundary

The QA core is tool-agnostic. The execution surface is not: today it is
Playwright, from the spec runner to the `expect(...)` AST and the aria snapshot.
The adapter boundary below is the Phase 2 target, not a description of code that
already exists.

```mermaid
flowchart LR
  subgraph CORE["Tool-Agnostic QA Core: implemented in v2/"]
    SC["statement_parts to rules to cases to check items"]
    OR["Deterministic orchestration and checkpoint resume"]
    BR["Broker MCP tool contract"]
    GT["Evidence, triage, repair and audit gates"]
  end
  subgraph ADP["Replaceable Execution Surface Adapter: Phase 2 target boundary (not yet abstracted in code)"]
    RUN["Test runner"]
    MAP["Static assertion mapper and linter"]
    SNAP["Surface snapshot and locator provider"]
    PROF["Target profile"]
  end
  CORE --> ADP
  ADP --> PW["Playwright adapter: current surface"]
  ADP --> CY["Cypress adapter: Phase 2"]
  ADP --> MOB["Appium or Maestro adapter: Phase 2"]
  ADP --> API["API client adapter: Phase 2"]
```

The adapter supplies four things: the runner, the static assertion mapper and
linter, the snapshot and locator provider, and the target profile. Phase 0
(owner decision 21 Dec 2026) put the target profile behind `v2/profile.ts`
and `v2/profiles/tokenmart.yaml`; the runner's localhost stack ports and the
rest of the adapter boundary remain open. The
upstream role schemas in `v2/schemas.ts` are surface-free, but the repair
proposal schema still fixes the `e2e/web/` spec path and the Playwright locator
pattern, and the `spec_lint` and `aria_snapshot` input schemas in
`v2/broker/tools.ts` are web-surface shaped. Moving those facts is Phase 2
work; the ADR is
[the tool-agnostic core decision](adr/tool-agnostic-qa-core-and-surface-adapters.md).

## 4. Component map

| Architectural component | Responsibility | Exact v2 file |
| --- | --- | --- |
| Role manifest and permission generator | Nine roles, reads/writes, tools, billing, gates, and the OpenCode deny rules | [v2/roles.yaml](../v2/roles.yaml), [v2/roles.ts](../v2/roles.ts) |
| Generated role contracts | The source-backed table of inputs, outputs, evidence and gates | [v2/contracts.ts](../v2/contracts.ts), [v2/CONTRACTS.md](../v2/CONTRACTS.md) |
| Orchestrator | Stage order, sharding, conditional jobs, retries and owner pauses | [v2/orchestrator/engine.ts](../v2/orchestrator/engine.ts) |
| Checkpoint and resume | Atomic state, a job's `inputHash`, the execution's `executionId`, reopen and usage preservation | [v2/orchestrator/state.ts](../v2/orchestrator/state.ts) |
| Deterministic gates | Watch, strategy, area cases, testability, automation, triage, audit and verify | [v2/orchestrator/gates.ts](../v2/orchestrator/gates.ts) |
| AST mapping and cross-check | Assertion-to-item mapping and unfailable-assertion rules | [v2/orchestrator/mapping-ast.ts](../v2/orchestrator/mapping-ast.ts), [v2/orchestrator/mapping.ts](../v2/orchestrator/mapping.ts) |
| Repair proposals | Packet building, D3 checks, trial run, kill-guard and approved apply | [v2/orchestrator/repair.ts](../v2/orchestrator/repair.ts) |
| Audit rework | At most two bounded rounds before the final audit: a first audit, additions by the writer, a check that restores every file it refuses | [v2/orchestrator/audit-rework.ts](../v2/orchestrator/audit-rework.ts) |
| Execution broker | Token-scoped MCP server, typed tools and audit log | [v2/broker/server.ts](../v2/broker/server.ts), [v2/broker/tools.ts](../v2/broker/tools.ts) |
| Egress control | Provider-host allowlist and JSONL audit | [v2/broker/egress-proxy.ts](../v2/broker/egress-proxy.ts) |
| Surface snapshot | `runAriaWorker` launches the Playwright aria snapshot worker in the runner jail for a declared route | [v2/broker/aria.ts](../v2/broker/aria.ts), [v2/broker/aria-worker.ts](../v2/broker/aria-worker.ts) |
| Read-only connectors | Five tools, `source_get`, `source_search`, `tracker_search`, `tracker_get_issue` and `chat_history`, with an untrusted-data marker | [v2/broker/connectors.ts](../v2/broker/connectors.ts) |
| Sandbox and backends | Seatbelt, bwrap and container jail construction | [v2/adapters/sandbox.ts](../v2/adapters/sandbox.ts), [v2/adapters/sandbox-backend.ts](../v2/adapters/sandbox-backend.ts) |
| Jail contract | The same escape probes against every backend | [v2/adapters/jail-contract.ts](../v2/adapters/jail-contract.ts) |
| Credential filtering | Auth-only OpenCode home, filtered by role provider and billing | [v2/adapters/opencode-home.ts](../v2/adapters/opencode-home.ts) |
| Execution and evidence | Suite execution, isolated reruns and evidence packets | [v2/orchestrator/runner.ts](../v2/orchestrator/runner.ts) |
| Archive redaction | Redact prompts, outputs, traces and copied files | [v2/orchestrator/archive.ts](../v2/orchestrator/archive.ts) |
| Run report | Cost, unit costs, security and gate lines, auditor peak | [v2/report.ts](../v2/report.ts) |
| PRD traceability | Statement, parts, rules, cases, items, assertion and last result | [v2/prd-analysis.ts](../v2/prd-analysis.ts) |
| Decision Inbox | One approval envelope for strategy, findings and repair proposals; a repair proposal is `approved` or `rejected`, never `edited` | [v2/inbox.ts](../v2/inbox.ts), [v2/cli.ts](../v2/cli.ts) |
| CLI and lifecycle | `init`, `run`, `resume`, `status`, `inbox`, `decide`, `retest`, `report`, `prd-analysis` | [v2/cli.ts](../v2/cli.ts) |
| Schemas | Versioned role outputs and decision records | [v2/schemas.ts](../v2/schemas.ts) |
| Judges and calibration | G-Eval rubrics, fake caller, Cohen's kappa gate | [v2/evals/judge.ts](../v2/evals/judge.ts), [v2/evals/calibrate.ts](../v2/evals/calibrate.ts) |
| Kill matrix | Seeded-bug kill rate with clean reruns and flaky exclusion | [v2/evals/kill-matrix.ts](../v2/evals/kill-matrix.ts) |
| Planted audit defects | Twelve synthetic defects for auditor recall and precision, and an opt-in extension of three with a missing stimulus | [v2/evals/audit-defects/defects.ts](../v2/evals/audit-defects/defects.ts), [v2/evals/audit-defects/eval.ts](../v2/evals/audit-defects/eval.ts), [v2/evals/audit-defects/missing-stimulus.ts](../v2/evals/audit-defects/missing-stimulus.ts) |
| Pre-registered evaluation | Held-out split, metrics, thresholds, stopping rules and limits | [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md) |
| Current Playwright execution surface | Runner, AST assertion mapper, aria snapshot provider, target facts, and the repair proposal's spec path and locator patterns (the Phase 2 adapter boundary) | [v2/broker/tools.ts](../v2/broker/tools.ts), [v2/orchestrator/mapping-ast.ts](../v2/orchestrator/mapping-ast.ts), [v2/broker/aria.ts](../v2/broker/aria.ts), [v2/broker/aria-worker.ts](../v2/broker/aria-worker.ts), [v2/prompts.ts](../v2/prompts.ts), [v2/schemas.ts](../v2/schemas.ts), [runner/src/cli.ts](../runner/src/cli.ts) |
| Target profile contract | Prompt facts in `TargetProfile.harness.prompt_facts`, built-in TokenMart values, profile-driven prompt/gate patterns; remaining surface adapters are Phase 2 | [v2/profile.ts](../v2/profile.ts), [v2/profiles/tokenmart.yaml](../v2/profiles/tokenmart.yaml) |

## 5. What code decides, in one paragraph

The model writes a strategy, cases, specs, triage claims, proposals and audit
findings. Code decides whether those outputs are structurally valid, grounded
in supplied evidence, mapped to every check item, safe to run, and safe to
apply. The model is never in the path that advances a stage, applies a repair,
or changes a test expectation. That is the architecture; the measured results
are a separate question, answered only by the pre-registered evaluation.
