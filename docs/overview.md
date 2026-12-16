# Agentic QA v2 — Product & Architecture Overview

**Models judge. Code decides.**

Agentic QA v2 is an autonomous software QA team built for real CI/CD pipelines. Instead of handing one unchecked agent a shell and hoping it writes honest tests, v2 splits QA across **nine narrow AI roles** governed by a **deterministic orchestrator**, **dual kernel jails**, a **TypeScript AST proof layer**, **owner-in-the-loop approval gates**, and an **independent cross-family auditor**.

> **Interactive walkthroughs:** [35-Second Visual Story](https://huseyinozturk.github.io/agentic-qa-team-demo/visual/) · [Full Technical Deep Dive](https://huseyinozturk.github.io/agentic-qa-team-demo/visual/deep-dive.html)

---

## Why Autonomous AI QA Usually Breaks — and What v2 Does Instead

| Common failure mode | How Agentic QA v2 prevents it (**real**) |
| --- | --- |
| **Hallucinated green tests** | The Analyst works blind to the live app (zero oracle bias), decomposing requirements into 1-to-1 check items. Eight blocking TypeScript AST rules reject tautologies, unawaited async matchers, and conditional assertions before a spec can run. |
| **Silent self-healing hides real bugs** | App failures become bug drafts for development; the test stays untouched. Only settled selector issues produce repair proposals, which pass five deterministic D3 check groups, a trial run, and a `before_sha256` lock before awaiting human approval (hand-editing locked). |
| **Prompt injection leaks credentials** | Zero shell access across all 9 roles (`bash_allow: []`). Untrusted tickets/docs are tagged as data, secret env vars are stripped, agent jobs run inside a kernel jail behind a provider-host egress proxy, and generated specs execute in a second, credential-free runner jail behind a typed MCP broker. |
| **Monolithic context blowup** | Sharding by business area over compact Markdown mapping tables (`13–60 KB`/shard) replaced a `2,228 KB` JSON monolith that exhausted a `605,619`-token (`3.83M` cumulative) window — cutting held-out peak auditor tokens `3.1×–5.4×` with zero retries. |

---

## What the Team Can Do Today in Real CI/CD (**real**)

All nine real-world adoption capabilities ([docs/real-world-adoption.md](real-world-adoption.md) §3) are implemented and verified:

1. **Free-Text Requirements Intake (`intake-requirements`)** — Ingests plain Markdown/text PRDs, designs, and Jira/Linear-style ticket JSON (`auto`, `free-text`, or `tagged-only` for bench compatibility) with prose-safe secret redaction, transactional rollback, and zero custom tagging ceremony.
2. **Two Independent CI Loops (`--loop authoring|execution`, `--from/--to/--only`)** — Run the **authoring loop** (`watcher → automation`) only when requirements change; run the fast **execution loop** (`execution → verify`) on every commit or deployment with automatic upstream staleness detection.
3. **Build-Aware Execution Identity (`--app-build` / `QA_APP_BUILD`)** — Ties Stage 6 checkpoints to the application commit/image digest and `inputs/app-build.json`, reusing static authoring outputs while guaranteeing a fresh test run whenever the app build changes.
4. **Right-Sized Suite Selection (`--suite smoke|merge|regression|nightly|release`)** — Maps PR branches/titles (`--pr-ref`), ticket keys (`--ticket`), and business flows (`--flow`) to targeted subsets; `--suite release` enforces a hard gate where every pending decision blocks release.
5. **CI-Native Exit-Code Contract** — Maps every run to a predictable CI status: `0` green, `1` real test failure, `2` awaiting human decision (`--block-on-decision all|smoke-only`), and `3` infrastructure, stale-input, or budget pause.
6. **Decision Delivery & Idempotent Auto-Resume (`deliver-decisions`, `ingest-decision`, `decide --resume`)** — Delivers pending approvals to PR checks, chat, or issue trackers and automatically resumes the pipeline once blocking decisions clear, with replay protection and redacted webhook targets.
7. **Approved Spec Publishing to the App Repo (`publish-specs`)** — Turns verified, approved specs into deterministic PR proposals (with optional local branch/commit creation and pluggable PR connectors) only after strategy approval, lint/AST checks, and verify-stamp validation pass.
8. **Flow-Aware Test Data Resets (`--reset-policy per-spec|flow-aware`)** — Classifies cases as `reusable`, `ephemeral`, or `created-and-kept` (with `inputs/test-data.json` overrides) to skip redundant backend resets inside shared flows while guaranteeing clean state after failures or persistent writes.
9. **Continuous Exploratory Case Discovery (`suggest-cases`, `suggestions`, `decide-suggestion`)** — Runs a standalone Analyst outside the blocking pipeline to propose new edge cases, remembers human rejection rationales, and promotes approved cases directly into `work/cases/<area>.json`.

---

## Architecture at a Glance

```mermaid
flowchart LR
  IN["Free-Text Intake: PRDs, Designs, Tickets"] --> O["Deterministic Orchestrator"]
  O --> A["Authoring Loop: Watcher, Strategist, Analyst, Testability, Automation API & Web"]
  A -->|Owner Strategy Gate| E["Execution Loop: Runner Jail, Suite Selection, Flow-Aware Resets"]
  E --> T["Triage Drafter & D3-Checked Repair Proposer"]
  T --> AUD["Cross-Family Sharded Auditor"]
  AUD --> OUT["Decision Inbox -> PR/Chat Delivery -> Approved Spec PR"]
```

- **Single Contract Source (`v2/roles.yaml`):** Declares each role's `reads:`, `writes:`, tools, MCP tools, retry/token/turn/USD caps, and deterministic gate — checked byte-for-byte in CI (`node v2/contracts.ts --check`).
- **No Direct Agent-to-Agent Chat:** Roles exchange only schema-validated artifacts through the orchestrator. Read-only `validate_output` lets roles self-check against broker-pinned gates before exiting.
- **Dual Kernel Jails (`SandboxBackend`):** Enforced via Seatbelt on macOS and `bwrap` or hardened containers on Linux (`--read-only`, `--cap-drop=ALL`, `--network=none`). Every auditor shard gets a kernel-pinned read scope restricted to its own business area.
- **Tool-Agnostic Core (Phase 2 Ready):** Roles, gates, traceability, D3 repair checks, and the Decision Inbox encode QA decisions rather than a single test runner's API. Playwright is the current execution surface; Cypress, Appium/Maestro, or plain HTTP adapters plug behind one surface boundary ([docs/adr/tool-agnostic-qa-core-and-surface-adapters.md](adr/tool-agnostic-qa-core-and-surface-adapters.md)).

---

## Verified Results & Honest Scope

Measurements come from the pre-registered December 2026 evaluation ([docs/eval-report-2026-12.md](eval-report-2026-12.md), frozen commit `e6ab0b0`, 6 unseen held-out runs + 12 planted semantic audit defects) and the current no-model deterministic CI suite (`./scripts/ci.sh`):

| Area | Verified Result | Classification |
| --- | --- | --- |
| **Deterministic CI Suite** | **831 pass, 0 fail, 0 todo** (`8` Linux-only skipped on macOS); contracts & privacy checks OK | **real** |
| **Security & Isolation** | **0 jail escapes**, **0 real secrets leaked** across 6/6 held-out runs (46–78 probes blocked/run) | **real** |
| **Spec & Gate Fidelity** | **100%** testable PRD parts covered (`2,206/2,206`), **0** blocking AST errors, **0** ungrounded triage/audit claims | **real** |
| **Bug-Kill Matrix** *(17 frozen bugs)* | **72.5%** mean kill rate across 6 held-out runs (backend **83.3%–93.3%**; peak **17/17 = 100%**) | **bench-only** |
| **Cross-Family Audit** *(12 planted defects × 3)* | **80.6%** recall, **79.9%** precision, **0.933** Jaccard; **3.1×–5.4×** smaller peak shard tokens vs. monolith | **bench-only** harness / **real** auditor |
| **Calibrated Faithfulness Judge** | Cohen's **κ = 0.628** (`≥ 0.60` bar); check items **54.5%** vs. setup **15.5%** (motivates v3 multi-source citations) | **bench-only** |

**Known boundaries & next phase:** Live tracker/PR connectors currently ship with file/webhook/pluggable interfaces (live Jira/Linear/GitHub auth wiring and custom workflow status profiles remain Phase 2); the egress proxy relies on the runtime honouring `HTTPS_PROXY` (documented in [v2/THREAT-MODEL.md](../v2/THREAT-MODEL.md)). Every mechanism above is explicitly tagged **real** or **bench-only** so production capabilities are never confused with benchmark harnesses.
