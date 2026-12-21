# Local UIs, Services & Ports Cheat Sheet

Quick reference for every browser UI, local HTTP service, static walkthrough, and CLI in this repository.

## At a Glance

| What | Type | URL | Start | Stop / Reset |
|---|---|---|---|---|
| **ClearLedger** (`demo-app/`) | Realistic B2B demo app (Web + API) | `http://127.0.0.1:3100` | `node demo-app/server.ts` | `Ctrl+C` · Reset data: `rm -rf demo-app/.data` |
| **TokenMart Web** (`web/`) | Bench e-commerce app (Web UI) | `http://127.0.0.1:5173` | `node control/cli.ts stack start` | `node control/cli.ts stack stop` |
| **TokenMart Backend API** (`be/`) | Bench REST API | `http://127.0.0.1:4010` | *(started by `stack start`)* | *(stopped by `stack stop`)* |
| **TokenMart Mock Integrations** | Payment / Sellers / Shipping | `http://127.0.0.1:4021` · `:4022` · `:4023` | *(started by `stack start`)* | *(stopped by `stack stop`)* |
| **Interactive Walkthroughs** (`docs/visual/`) | Static HTML (no server needed) | Local file in browser | `open docs/visual/index.html` | Close tab |
| **Visual Bench Server** (`v2/evals/visual-bench/`) | Bench-only visual eval server | `http://127.0.0.1:5174` | Started programmatically by visual evals | Stops when eval exits |
| **Agentic QA v2** (`v2/cli.ts`) | **CLI only (no Web UI)** | — | `node v2/cli.ts --help` | Outputs Markdown/JSON reports to workspace `work/` |

---

## 1. ClearLedger (Realistic Demo App — `demo-app/`)

Zero-dependency B2B Team Expense & Reimbursement Portal used to test Agentic QA v2 outside the TokenMart benchmark.

- **Web UI:** `http://127.0.0.1:3100`
- **Health check:** `http://127.0.0.1:3100/api/health`
- **Start:**
  ```bash
  node demo-app/server.ts
  ```
- **Custom port / isolated data dir:**
  ```bash
  PORT=3200 DATA_DIR=./tmp-clearledger node demo-app/server.ts
  ```
- **Reset to seeded state:** Stop the server (`Ctrl+C`) and delete `demo-app/.data/store.json` (or `rm -rf demo-app/.data`).
- **Demo accounts** (also one-click fillable on the sign-in screen):
  - **Employee:** `alice@example.test` / `EmployeePass123!`
  - **Manager (Engineering):** `bob@example.test` / `ManagerPass123!`
  - **Finance (Operations):** `carol@example.test` / `FinancePass123!`

---

## 2. TokenMart (Frozen Benchmark Stack — `web/`, `be/`, `integrations/`)

The 5-service mock e-commerce stack used by the TokenMart benchmark (`bench-only`).

- **Start all 5 services:**
  ```bash
  node control/cli.ts stack start
  ```
- **Check status:**
  ```bash
  node control/cli.ts stack status
  ```
- **Stop all 5 services:**
  ```bash
  node control/cli.ts stack stop
  ```
- **Addresses:**
  - Web UI: `http://127.0.0.1:5173`
  - Backend API: `http://127.0.0.1:4010`
  - Payment mock: `http://127.0.0.1:4021`
  - Sellers mock: `http://127.0.0.1:4022`
  - Shipping mock: `http://127.0.0.1:4023`
- **Frontend-only Vite dev mode** (optional):
  ```bash
  cd web && npm run dev
  ```

---

## 3. Agentic QA v2 Control Plane (CLI — No Web UI Yet)

Agentic QA v2 runs from the terminal and writes structured artifacts (`work/report.md`, `work/design-coverage.md`, `work/strategy.json`, `work/cases/*.json`, `e2e/web/*.spec.ts`) into a workspace directory.

- **Show all commands:**
  ```bash
  node v2/cli.ts --help
  ```
- **Initialize a real project workspace (e.g. ClearLedger):**
  ```bash
  node v2/cli.ts init --project demo-app/qa-project.yaml --workspace /tmp/cl-ws
  ```
- **Run a standalone stage slice (e.g. strategist through analyst):**
  ```bash
  node v2/cli.ts run --workspace /tmp/cl-ws --from strategist --to analyst
  ```
- **Check workspace status:**
  ```bash
  node v2/cli.ts status --workspace /tmp/cl-ws
  ```

---

## 4. Static HTML Visual Walkthroughs (`docs/visual/`)

No server is required; open directly in any browser:

```bash
open docs/visual/index.html       # Main walkthrough
open docs/visual/overview.html    # High-level overview
open docs/visual/deep-dive.html   # Architecture deep dive
```

---

## 5. Quick Port Check (If Something Won't Start)

See what is currently holding any of the local ports:

```bash
lsof -nP -iTCP:3100,4010,4021,4022,4023,5173,5174 -sTCP:LISTEN
```
