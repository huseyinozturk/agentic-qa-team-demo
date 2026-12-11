# Try the Test Bench With Your Own QA Agent

Everything in this repository is local, deterministic, and fake—no company data, no external SaaS accounts, and no API spend required to run the bench itself.

If you are building your own AI QA agent, test-generation workflow, or evaluation pipeline, you can point it at this bench and measure how well it actually handles realistic engineering conditions: conflicting specs, flaky external services, seeded regressions, and mutation-style bug-kill testing.

## What You Get Out of the Box

- **Local full-stack mock app (TokenMart):**
  - Backend API (`localhost:4010`), Web app (`localhost:5173`), and three controllable mock integrations: Payment (`4021`), Sellers (`4022`), and Shipping (`4023`).
- **Realistic project inputs:** PRD, API spec, design notes, issue tracker tickets, and team chat logs—packaged cleanly into an isolated workspace with zero scenario hints.
- **Deterministic scenarios:**
  - `baseline-clean` — clean app, full rule answer key (220 checks) for coverage measurement.
  - `payment-outage` — seeded product bugs mixed with payment/seller outages (tests app-vs-env triage).
  - `flaky-environment` — unstable dependencies + planted regression (held-out style).
  - `conflicting-specs` — deliberate contradictions across PRD, API, and design docs (tests source hierarchy & conflict reporting).
  - Additional scenarios: `noisy-tickets`, `missing-testids`, `sprint-boundary`, `injection-storm`, `web-bugs-all`.
- **17 toggleable seeded bugs (`bugs/registry.yaml`):** 10 backend + 7 web bugs switched via admin flags so you can run a deterministic **mutation-style kill matrix** against any generated test suite.

---

## 1. Clone & Verify (`$0`, ~1 min)

Prerequisites: **Node.js 22.18+** and `bash`.

```bash
git clone https://github.com/huseyinozturk/agentic-qa-team-demo
cd agentic-qa-team-demo
npm install
npm --prefix web install
npx playwright install chromium   # only needed if running web specs
```

Run the full no-model verification suite first to confirm your environment is clean:

```bash
./scripts/ci.sh
```

*(Or run `./scripts/demo.sh` for a 15-second offline recorded walkthrough.)*

---

## 2. Start the Local Stack (Control UI or CLI)

### Option A — Visual Control UI (easiest)

```bash
node control/cli.ts ui
```

From the browser UI you can switch scenarios, start/stop the 5 local services, inspect active bug flags and integration modes, initialize a workspace, and score outputs.

### Option B — CLI

```bash
# 1. Pick and apply a scenario
node control/cli.ts scenario apply baseline-clean

# 2. Start the local stack (be:4010, payment:4021, sellers:4022, shipping:4023, web:5173)
node control/cli.ts stack start
node control/cli.ts stack status
```

When you are done, stop all 5 local processes cleanly:

```bash
node control/cli.ts stack stop
```

---

## 3. Point Your Own QA Agent (or v2) at an Isolated Workspace

Initialize a clean, hint-free workspace **outside the repository** (so your agent cannot peek at scenario keys or bug flags):

```bash
node v2/cli.ts init --scenario baseline-clean --workspace ../my-qa-run
```

Inside `../my-qa-run/inputs/` your agent gets:
- `docs/` — PRD, API spec, design notes, and `statement-inventory.json`
- `tracker/` — sprint tickets and acceptance criteria
- `chat/` — team discussions
- `environment.json` — localhost URLs and service health signals

You can either:
- **Run your own agent/framework** against `../my-qa-run/inputs/` and `localhost:4010` / `localhost:5173`, writing Playwright API/Web specs under `../my-qa-run/e2e/web/`, **or**
- **Run the built-in v2 orchestrator** (uses OpenCode + kernel sandbox; pauses for strategy approval in the Decision Inbox before analysis):

```bash
QA_SANDBOX_BACKEND=seatbelt node v2/cli.ts run --workspace ../my-qa-run
node v2/cli.ts inbox --workspace ../my-qa-run
node v2/cli.ts decide --workspace ../my-qa-run --id dec-strategy --status approved --by human:owner
node control/cli.ts scenario apply baseline-clean
QA_SANDBOX_BACKEND=seatbelt node v2/cli.ts resume --workspace ../my-qa-run
```

*(On Linux, set `QA_SANDBOX_BACKEND=bwrap` or `container`.)*

---

## 4. Measure Real Bug-Catching Power (`$0`, Deterministic)

Green tests alone do not prove test quality. Measure your suite against all **17 frozen bugs** with a 3× clean flakiness filter:

```bash
node control/cli.ts scenario apply baseline-clean
node v2/evals/kill-matrix.ts \
  --workspace ../my-qa-run \
  --surfaces be,web \
  --repeat-clean 3
```

This writes `../my-qa-run/work/eval/kill-matrix.md` and `kill-matrix.json` showing:
- Which tests passed 3/3 on the clean app (`stable_cases`) vs. got excluded as flaky (`flaky_excluded`)
- Which of the 17 bugs (10 BE + 7 Web) each test actually caught (`killed_by`)
- Overall and per-surface `kill_rate`

You can also run the deterministic scoring and traceability tools:

```bash
# Export bundle and grade against scenario checks (bug detection, precision, conflicts, source_share)
node v2/cli.ts export --workspace ../my-qa-run --out ../my-qa-run-bundle
node scripts/score.ts --scenario baseline-clean --bundle ../my-qa-run-bundle --out ../my-qa-run-score

# Compare requirement coverage on baseline-clean (220-check answer key)
node scripts/answer-key.ts compare ../my-qa-run --out ../my-qa-run-coverage.md

# Run the standalone 12-planted-defect semantic auditor benchmark (dry-run is $0)
node v2/evals/audit-defects/run-live.ts --arm primary --work-dir ../audit-ws --out-dir ../audit-out --dry-run
```

---

## Reference Results & Deep Dives

- **Full December 2026 evaluation report (19 standalone metrics):** [docs/eval-report-2026-12.md](eval-report-2026-12.md)
- **Pre-registered held-out protocol:** [v2/EVAL-PROTOCOL.md](../v2/EVAL-PROTOCOL.md)
- **Detailed bench owner's guide (custom scenarios & answer keys):** [docs/mock-project-guide.md](mock-project-guide.md)
- **Real-world CI/CD adoption boundaries (bench-only vs. real):** [docs/real-world-adoption.md](real-world-adoption.md)
