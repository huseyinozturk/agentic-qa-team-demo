# Agentic QA Team (v2): Deterministic Control Plane for Narrow AI QA Agents

**Models judge. Code decides.** Narrow, role-scoped AI agents handle judgment calls—watching product changes, decomposing requirements, authoring test specs, triaging failures, proposing repairs, and running cross-family audits—around a **deterministic TypeScript orchestrator** that owns control flow, test execution, validation, budgets, checkpoints, and security boundaries.

Agents never message each other directly: every handoff is a typed file verified by deterministic code gates before the next stage can start.

---

## Interactive Walkthrough (no install)

[![Agentic QA v2 — 35-second animated story](docs/img/walkthrough.png)](https://huseyinozturk.github.io/agentic-qa-team-demo/)

- **35-second animated story (start here):** [huseyinozturk.github.io/agentic-qa-team-demo](https://huseyinozturk.github.io/agentic-qa-team-demo/)
- **3-page product & architecture overview (printable / PDF-ready):** [huseyinozturk.github.io/agentic-qa-team-demo/visual/overview.html](https://huseyinozturk.github.io/agentic-qa-team-demo/visual/overview.html)
- **Full technical deep dive (interactive lab):** [huseyinozturk.github.io/agentic-qa-team-demo/visual/deep-dive.html](https://huseyinozturk.github.io/agentic-qa-team-demo/visual/deep-dive.html)

---

## Core Architectural Controls

1. **No direct agent chat — file handoffs + code gates:** Every role has one declared read set, write set, tool list, and gate in [v2/roles.yaml](v2/roles.yaml) (rendered and verified byte-for-byte in [v2/CONTRACTS.md](v2/CONTRACTS.md)). Only the orchestrator advances a stage.
2. **Spec-first Analyst isolated from the live app:** The Analyst decomposes PRD statements into `statement_parts` → atomic `rules` → `cases` → `check items` without browser, ARIA, or app access, preventing oracle bias (confirming buggy behavior instead of product intent). Code rejects any testable statement part left uncovered.
3. **1-to-1 AST proof before execution:** Before any spec runs, a TypeScript AST scanner ([v2/orchestrator/mapping-ast.ts](v2/orchestrator/mapping-ast.ts)) verifies every check item maps 1-to-1 to an awaited, unconditional assertion carrying its item ID and expected value (8 blocking rule kinds + 1 flag), paired with a seeded-bug kill-matrix harness ([v2/evals/kill-matrix.ts](v2/evals/kill-matrix.ts)).
4. **Dual kernel jail & host MCP broker:** Every agent job runs in a shell-free kernel jail (`bash_allow: []`, `skill`/`task`/`webfetch` denied, kernel-pinned read/write scopes, loopback-only egress proxy). Agent-written Playwright specs execute in a **second, credential-free runner jail** behind the `qa-bench` host MCP broker (4 typed execution tools + 5 read-only connectors whose results carry an `untrusted-data` marker). Enforced via macOS Seatbelt and Linux `bwrap` / hardened container backends.
5. **No autonomous self-healing:** App failures become bug drafts for development. Only settled selector or test-script failures reach `repair-proposer`, which cannot edit or execute specs; proposals must pass 5 deterministic D3 check groups, an isolated trial run, and a kill-guard before landing in the **Decision Inbox**, where the owner can only `approve` or `reject` (with `before_sha256` re-verification on apply—manual `edited` bypass is refused).
6. **Sharded cross-family audit:** File forensics on an earlier monolithic 7-area auditor session (`2.5k → 605,619` final-turn tokens; `3.83M` cumulative) revealed that `2,228 KB` of JSON mapping contained only `10.8%` substance (`v2/LESSONS-LEARNED.md` §5). Audits are sharded per business area over compact `13–60 KB` Markdown tables with kernel-pinned per-shard read scopes and audited by a **different model family (`LLM B` auditing `LLM A`)**.

```mermaid
flowchart LR
  IN["PRD · Tickets · Chat"] --> ORCH["Deterministic Orchestrator\n(control flow · budgets · checkpoints · gates)"]
  ORCH <-->|"typed files + code gates\n(no direct agent chat)"| ROLES["Narrow AI Roles (LLM A)\nWatcher · Strategist · Analyst · Judge\nAutomation · Triage · Repair"]
  ORCH <-->|"sharded 13–60 KB tables"| AUD["Cross-Family Auditor (LLM B)"]
  ROLES -->|"MCP tools over loopback\n(Jail 1: no shell)"| BROKER["Host MCP Broker (qa-bench)\nno model credentials"]
  BROKER -->|"Playwright + ARIA\n(Jail 2: credential-free)"| APP["Local Target Stack"]
  ORCH -->|"verified proposals & drafts"| OWNER(("Owner Decision Inbox\napprove · reject"))
```

---

## Quickstart: Run the Deterministic Suite (`$0`, no model calls)

Prerequisites: **Node.js 22.18+** (runs TypeScript natively, no build step) and `bash`.

```bash
git clone https://github.com/huseyinozturk/agentic-qa-team-demo
cd agentic-qa-team-demo
./scripts/ci.sh
```

`./scripts/ci.sh` runs the complete no-model verification pipeline:
- Type-checks `v2/` (`tsc --noEmit`)
- Runs the full unit, integration, AST mapping, repair-proposal, archive-redaction, and kernel jail escape/contract test suites
- Checks generated role contracts and the threat-model matrix byte-for-byte (`node v2/contracts.ts --check`)
- Runs the privacy and secret scanner (`./scripts/privacy-check.sh`)

Smaller slices of the same tests, also `$0`, are cumulative: `npm run test:smoke` (is the core up?), `npm run test:critical` (smoke plus what must never break) and `npm run test:regression` (everything, including the ClearLedger demo app). The [test case catalog](docs/test-cases/README.md) (in Turkish) says what each scenario guarantees. It is generated from `scripts/test-tiers.json`; a test file that no scenario lists fails `npm test`.

---

## Verified Controls & December 2026 Live Evaluation

This repository separates **deterministically verified controls** from **live held-out evaluation runs**. Every measured value in the report carries a run id, date, frozen commit SHA, and captured verify stamp.

| Area | Status | Source |
|---|---|---|
| Role contracts, 0 shell, deny rules, budget caps & checkpoints | **Verified (deterministic CI — 898 pass, 8 skipped, 0 fail)** | [v2/BASELINE.md](v2/BASELINE.md), [v2/CONTRACTS.md](v2/CONTRACTS.md) |
| Real-world CI/CD adoption (free-text intake, dual loops, suite selection, build identity, exit codes, decision delivery, spec publishing, flow-aware resets, case suggestions) | **Verified (`9 / 9` code gaps closed in deterministic CI)** | [docs/real-world-adoption.md](docs/real-world-adoption.md), [3-page overview](https://huseyinozturk.github.io/agentic-qa-team-demo/visual/overview.html) |
| Dual kernel jails (macOS Seatbelt escape suite; Linux bwrap/container contract) | **Verified (`0 escapes` across CI + 6/6 held-out)** | [v2/THREAT-MODEL.md](v2/THREAT-MODEL.md), [v2/test/jail-escape.test.ts](v2/test/jail-escape.test.ts) |
| 1-to-1 AST assertion mapper (8 blocking rules + 1 flag) | **Verified (`0` `error:*` AST flags across 6/6 held-out)** | [v2/orchestrator/mapping-ast.ts](v2/orchestrator/mapping-ast.ts) |
| D3 repair checks (5 groups, 48 KB packet cap, `before_sha256` owner apply) | **Verified (`0` lost kills across 6/6 held-out)** | [v2/orchestrator/repair.ts](v2/orchestrator/repair.ts) |
| Cross-family judge calibration (`kappa >= 0.6`) & 12 planted audit defects | **Measured (`κ = 0.628` trusted; `80.6%` recall / `79.9%` precision on `$0` auditor)** | [docs/eval-report-2026-12.md](docs/eval-report-2026-12.md) |
| Consolidated held-out series (`e6ab0b0`, 6/6 primary runs, 19 standalone metrics) | **Measured (`72.5%` mean / `100%` peak kill rate, `100%` `source_share`, `0` real secret leaks)** | [docs/eval-report-2026-12.md](docs/eval-report-2026-12.md), [v2/EVAL-PROTOCOL.md](v2/EVAL-PROTOCOL.md) |

---

## Architecture, Evaluation & Decision Records

| Document | What it covers |
|---|---|
| [docs/visual/overview.html](https://huseyinozturk.github.io/agentic-qa-team-demo/visual/overview.html) | **3-Page Product & Architecture Overview** — printable / PDF-ready brief covering the architecture, 9 real-world CI/CD capabilities, security boundaries, and verified numbers |
| [docs/eval-report-2026-12.md](docs/eval-report-2026-12.md) | **December 2026 Live Evaluation Report** — all 19 standalone metrics across 6/6 held-out runs, judge calibration, head-to-head auditor arms, and recorded deviations |
| [docs/architecture-v2.md](docs/architecture-v2.md) | End-to-end 14-stage pipeline, dual-jail broker boundary, Phase 2 surface adapter boundary, and full component map |
| [docs/real-world-adoption.md](docs/real-world-adoption.md) | Real-world CI/CD adoption guide and bench-only vs. production mechanism boundaries |
| [v2/BASELINE.md](v2/BASELINE.md) | Current deterministic baseline, closed gaps, and open Phase 2 items |
| [v2/CONTRACTS.md](v2/CONTRACTS.md) | Generated source-backed contract table for every role |
| [v2/THREAT-MODEL.md](v2/THREAT-MODEL.md) | OWASP LLM threat mapping, dual-jail isolation model, and residual risks |
| [v2/CONNECTORS.md](v2/CONNECTORS.md) | Read-only MCP connectors and how the team connects to real trackers/chat |
| [v2/EVAL-PROTOCOL.md](v2/EVAL-PROTOCOL.md) | Pre-registered held-out scenarios, `pass@k` / `pass^k`, judge calibration, and stopping rules |
| [v2/SCORECARD.md](v2/SCORECARD.md) | The evaluation plan's scenario split and its 19-metric scorecard |
| [docs/adr/](docs/adr/) | Architecture Decision Records (tool-agnostic QA core, owner-approved repairs, sandbox runtimes, LLM judge, pinned context vs. skills) |

---

## Try the Test Bench With Your Own QA Agent

To evaluate any AI QA agent without private company access, the repo includes a complete local **test bench**: a mock e-commerce stack (backend API, web app, mobile app, three mock third-party services), owner-editable project tools (tracker, chat, designs, citable docs), 17 toggleable seeded bugs (`kill-matrix.ts`), and deterministic scenarios with answer keys.

- **Quickstart guide (bring your own agent or run v2):** [docs/try-the-bench.md](docs/try-the-bench.md)
- **Local stack:** `node control/cli.ts scenario apply <name>` picks a scenario and `node control/cli.ts stack start` starts the backend, web app and three mock services.
- **Isolated workspace:** `node v2/cli.ts init --scenario <name> --workspace ../my-qa-run` builds a hint-free workspace outside the repository for your agent or the v2 orchestrator.
- **Bug-catching power:** `node v2/evals/kill-matrix.ts --workspace ../my-qa-run --surfaces be,web --repeat-clean 3` runs a suite against all 17 seeded bugs.
- **Test bench guide:** [docs/test-bench-guide.md](docs/test-bench-guide.md).

---

## Honest Limits & Privacy

- **Execution surface coupling (Phase 2):** The QA core (`v2/`) is tool-agnostic, while the current runner, AST mapper, and ARIA snapshot worker are coupled to Playwright. Extracting the replaceable execution surface adapter (for Cypress, Appium/Maestro, or plain API clients) is documented in [docs/adr/tool-agnostic-qa-core-and-surface-adapters.md](docs/adr/tool-agnostic-qa-core-and-surface-adapters.md).
- **Residual sandbox risk:** Egress control relies on the jailed runtime honoring `HTTPS_PROXY`; Linux `bwrap` and container contract suites run in a separate Linux CI lane (8 Linux cases are skipped on macOS).
- **Privacy gate:** `./scripts/privacy-check.sh` scans all tracked and untracked files for private identifiers, secrets, non-placeholder emails, and unallowlisted URLs.
