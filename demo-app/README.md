# ClearLedger — Team Expense & Reimbursement Portal

ClearLedger is a self-contained B2B SaaS demo application for capturing team expenses, routing manager and Finance approvals, enforcing monthly department budgets, tracking reimbursements, and exporting approved spend as CSV.

It is built with zero external runtime dependencies: a pure Node.js (22.18+ / 24) TypeScript server using only built-in modules, plus a local HTML/CSS/JS single-page interface with no CDNs, web fonts, or images.

---

## Quick Start

From the repository root:

```bash
node demo-app/server.ts
```

Then open `http://localhost:3100` in a browser. The first start creates `demo-app/.data/store.json` and seeds departments, demo users, and sample expenses for the current month.

There is no `npm install` step for the application itself.

### Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3100` | HTTP port. Set `PORT=0` to let the operating system choose an ephemeral port. |
| `HOST` | `127.0.0.1` | Bind address. |
| `DATA_DIR` | `demo-app/.data` | Directory containing `store.json`. Created automatically if missing. |
| `SESSION_SECRET` | Ephemeral random value | HMAC secret for signing session tokens. Set this to keep sessions valid across restarts. |

Example with a separate data directory:

```bash
DATA_DIR=./demo-data SESSION_SECRET=local-development-secret PORT=3200 node demo-app/server.ts
```

The server logs the address it is listening on, for example:

```
ClearLedger listening on http://127.0.0.1:3100
```

Delete `DATA_DIR/store.json` (or the whole data directory) to reset to the seeded state. An existing store is never re-seeded, so a store from an earlier version does not contain demo accounts that were added later. The default `.data/` directory is git-ignored.

### Using `createServer` in tests

`demo-app/server.ts` exports a synchronous factory so tests can boot isolated instances without touching the CLI entrypoint:

```ts
import { createServer } from "./server.ts";

const server = createServer({
  dataDir: "./demo-data-test", // optional; defaults to DATA_DIR or demo-app/.data
  sessionSecret: "test-secret", // optional; defaults to SESSION_SECRET or a random value
  now: () => new Date("2026-12-21T12:00:00.000Z"), // optional clock override
});
server.listen(0, "127.0.0.1");
```

The server only starts listening when `server.ts` is invoked directly as the main module, so importing `createServer` has no side effects beyond loading or seeding the store.

---

## Seeded Demo Accounts

All demo accounts use the `@example.test` domain. Passwords are stored hashed with `scrypt` and a per-user random salt.

| Name | Role | Department | Email | Password | What they can do |
| --- | --- | --- | --- | --- | --- |
| Alice Chen | Employee | Engineering | `alice@example.test` | `EmployeePass123!` | Create and submit her own expenses; see only her own records; comment on her own expenses. |
| Bob Patel | Manager | Engineering | `bob@example.test` | `ManagerPass123!` | Review Engineering submissions, approve or reject them, and view own + Engineering expenses. Cannot approve his own expenses. |
| Carol Rivera | Finance | Operations | `carol@example.test` | `FinancePass123!` | See all expenses, give final approval to escalated expenses over $1,000.00, issue reimbursements, view budgets, and export CSV. |
| Noah Bennett | Manager | Engineering | `noah@example.test` | `EngineeringPass123!` | Second Engineering manager: same access as Bob, and can decide on the expenses Bob files. Cannot approve own expenses. |
| Nadia Haddad | Manager | Operations | `nadia@example.test` | `OperationsPass123!` | Review Operations submissions, including those Carol files. Cannot see Engineering or Design expenses, and cannot approve own expenses. |

The sign-in screen includes a demo account helper card that fills the form for Alice, Bob, or Carol with one click. Noah and Nadia sign in with the credentials above.

### Seeded Departments and Sample Data

| Department | Monthly budget cap |
| --- | --- |
| Engineering | $5,000.00 (`500000` cents) |
| Design | $3,000.00 (`300000` cents) |
| Operations | $4,000.00 (`400000` cents) |

The seed also includes seven realistic expenses dated in the current month: an Alice draft, a submitted software expense, an escalated pending-finance travel expense, an approved office expense, a reimbursed meals expense, a Bob draft, and a Carol draft. That gives the dashboard, budget bars, manager queue, Finance queue, and CSV export live data immediately after first boot. Noah and Nadia start without expenses of their own.

---

## Business Rules at a Glance

- **Amount bounds:** integer cents from `1` ($0.01) to `1,000,000` ($10,000.00); invalid amounts return `400 INVALID_AMOUNT`.
- **Category caps:** meals $75.00, office $300.00, software $500.00, other $1,000.00, travel $2,500.00. Exceeding the cap returns `400 CATEGORY_CAP_EXCEEDED`.
- **Receipt threshold:** drafts do not need a receipt. Submitting an expense of $50.00 or more without a non-empty `receiptRef` returns `400 RECEIPT_REQUIRED`; $49.99 submits without one.
- **Dual approval:** submitted expenses of $1,000.00 or less are approved directly by a manager in the same department (budget check applies). Expenses of $1,000.01 or more go to `pending_finance` for final Finance approval (budget check applies there).
- **Self-approval:** never allowed; returns `403 SELF_APPROVAL_FORBIDDEN`.
- **Date window:** valid `YYYY-MM-DD`, not in the future (`400 FUTURE_DATE_NOT_ALLOWED`), and no earlier than 90 days ago (`400 EXPENSE_TOO_OLD` for 91+ days). 90 days ago is allowed. Enforced on create, update, and submit.
- **Monthly budgets:** approving an expense that would push the department's committed spend (`approved` + `reimbursed`) for that expense's month over the cap returns `409 BUDGET_EXCEEDED` and leaves the expense unchanged.
- **Lifecycle:** `draft → submitted → pending_finance → approved → reimbursed`, with `withdraw` (`submitted → draft`), `reject` (`submitted`/`pending_finance → rejected`, reason at least 10 characters), and `reopen` (`rejected → draft`). Editing and deleting are only allowed while a draft and only by the owner.
- **Visibility:** employee = own expenses; manager = own + same department; Finance = all expenses. Unauthorized reads and actions return `403 FORBIDDEN`.
- **Reimbursement:** Finance only, from `approved`; sets `reimbursedAt` and `reimbursementRef` (`REIMB-<id>`).
- **CSV export:** Finance only; approved + reimbursed expenses; optional `month=YYYY-MM`; RFC 4180 escaping with CRLF rows.
- **Comments and audit trail:** readable users can comment (1–500 characters); all lifecycle events append to `auditLog`.

---

## API Summary

All endpoints live under `/api`. Authenticated browser sessions use the `cl_session` cookie; API clients can send the token returned by register or login as a bearer token in the `Authorization` header. When an `Authorization` header is present it is the only credential checked (the cookie is ignored), so a malformed, expired, or revoked header token is rejected with `401` even if a valid cookie is also sent.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Public | Health check: `{ "ok": true, "service": "clearledger" }`. |
| `POST` | `/api/auth/register` | Public | Create an employee account; returns `{ token, user }` and sets the session cookie. |
| `POST` | `/api/auth/login` | Public | Sign in; returns `{ token, user }` and sets the session cookie. |
| `POST` | `/api/auth/logout` | Public | Clear the cookie, revoke the presented token, return `204`. |
| `GET` | `/api/auth/me` | Any | Return the signed-in user. |
| `GET` | `/api/expenses` | Any | Role-scoped list with `status`, `category`, `department`, `search`, `minAmountCents`, `maxAmountCents`, `page`, `limit`. |
| `POST` | `/api/expenses` | Any | Create a draft expense. |
| `GET` | `/api/expenses/:id` | Read access | Fetch one expense. |
| `PATCH` | `/api/expenses/:id` | Owner, draft | Update fields on a draft (full policy re-validation). |
| `DELETE` | `/api/expenses/:id` | Owner, draft | Delete a draft. |
| `POST` | `/api/expenses/:id/submit` | Owner, draft | Submit for approval. |
| `POST` | `/api/expenses/:id/withdraw` | Owner, submitted | Return to draft. |
| `POST` | `/api/expenses/:id/reopen` | Owner, rejected | Reopen as draft and clear rejection reason. |
| `POST` | `/api/expenses/:id/approve` | Manager (same dept) / Finance | Approve or escalate according to amount and status. |
| `POST` | `/api/expenses/:id/reject` | Manager (same dept) / Finance | Reject with a reason of at least 10 characters. |
| `POST` | `/api/expenses/:id/reimburse` | Finance, approved | Mark reimbursed and record `reimbursedAt` and `reimbursementRef`. |
| `POST` | `/api/expenses/:id/comments` | Read access | Add a comment (1–500 characters). |
| `GET` | `/api/budgets?month=YYYY-MM` | Any | Department budget summaries for a month (defaults to current UTC month). |
| `GET` | `/api/expenses/export.csv?month=YYYY-MM` | Finance | Download approved/reimbursed expenses as CSV. |

Errors use the envelope `{ "error": "CODE", "message": "...", "details"?: { ... } }`. See [docs/API.md](docs/API.md) for the complete request/response specification, status codes, and examples.

### Quick curl example

```bash
# Health
curl http://localhost:3100/api/health

# Sign in and capture the token
TOKEN=$(curl -s -X POST http://localhost:3100/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"alice@example.test","password":"EmployeePass123!"}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token))')

# List Alice's expenses
curl http://localhost:3100/api/expenses -H "Authorization: Bearer $TOKEN"

# Current month budgets
curl "http://localhost:3100/api/budgets" -H "Authorization: Bearer $TOKEN"
```

---

## Web Interface

The browser application is served from `demo-app/public/`:

- **Sign in / Create account:** split-screen auth with role-specific demo accounts helper card and inline validation.
- **Dashboard:** KPI cards (drafts, in review, approved, reimbursed), department budget bars with committed/pending segments and a month picker, role-specific queue panel, and recent expenses.
- **Expenses:** searchable, filterable, paginated list with role-aware columns and a New expense flow. Title adapts to role ("My Expenses", "Team Expenses", "All Expenses").
- **Approval Queue (manager):** submitted department expenses awaiting decision, with Approve / Approve & escalate / Reject actions and a read-only "With Finance" section.
- **Finance Queue (finance):** pending final approvals, approved expenses ready to reimburse, summary stats, and CSV export with an optional month.
- **New / Edit Expense modal:** title, merchant, category with live cap hint, dollar amount, date with 90-day window bounds, receipt reference, notes with counter, inline and server error mapping.
- **Expense detail drawer:** amount and status, rejection/reimbursement callouts, metadata, notes, role- and state-aware actions, comments, and audit timeline.
- **Reject and confirmation modals:** rejection reason capture with minimum length validation and delete-draft confirmation.

The interface uses semantic HTML, native `<dialog>` elements, `role="alert"` banners, labelled inputs, status pills with text, and `aria-current` navigation state. Only nine high-level `data-testid` attributes exist (`login-screen`, `app-shell`, `dashboard-view`, `expenses-view`, `approval-queue-view`, `finance-queue-view`, `expense-modal`, `expense-drawer`, `toast-region`).

---

## Project Structure

```
demo-app/
├── README.md
├── qa-project.yaml           # target profile for the QA pipeline: docs, surfaces, actors, locators
├── server.ts                 # HTTP server, routing, RBAC, and createServer factory
├── lib/
│   ├── auth.ts               # scrypt password hashing and HMAC-SHA256 session tokens
│   ├── domain.ts             # date window, amount/category validation, visibility, CSV helpers
│   ├── store.ts              # atomic JSON persistence and automatic seed data
│   └── types.ts              # shared types, constants, category and department caps
├── public/
│   ├── index.html            # single-page app shell, auth screen, dialogs
│   ├── styles.css            # slate/indigo design system and responsive layout
│   └── app.js                # client-side state, routing, rendering, and API calls
├── qa/
│   └── support.ts            # sign-in and API helpers for the generated tests
├── test/
│   ├── smoke.test.ts         # node:test end-to-end API smoke suite
│   ├── adversarial.test.ts   # node:test state matrix, security, policy boundaries, persistence, intake
│   └── ui.e2e.test.ts        # node:test + headless Chromium browser end-to-end suite
├── docs/
│   ├── PRD.md                # Product Requirements Document
│   ├── API.md                # REST API specification
│   ├── DESIGN.md             # Screen-by-screen UI/UX specification
│   └── tickets.json          # Sprint 14 sample backlog (CL-101 to CL-108)
└── .gitignore                # ignores .data/ and temp files
```

---

## Running Tests and Checks

From the repository root:

```bash
# End-to-end smoke tests (boots the server on an ephemeral port with a temp data dir)
node --test demo-app/test/smoke.test.ts

# Adversarial API suite (in-process server with a controllable clock)
node --test demo-app/test/adversarial.test.ts

# Browser end-to-end suite (real server process on PORT=0 + headless Chromium)
node --test demo-app/test/ui.e2e.test.ts

# Everything at once
node --test demo-app/test/*.test.ts

# Repository privacy check (English-only content, example.test emails, no external assets/URLs)
./scripts/privacy-check.sh
```

The smoke suite covers server boot and static assets, registration/login/logout with cookie and Bearer sessions, RBAC visibility and self-approval blocking, amount and category boundaries, receipt and dual-approval thresholds, the 90-day/future date window, monthly budget enforcement (including the exact-fit boundary), withdraw/reject/reopen/edit/resubmit/reimburse transitions, comments and audit log, filtering/pagination, budget summaries, RFC 4180 CSV export, the workflows of the second Engineering manager and the Operations manager, and the documented request details (blank query parameters, untrimmed notes, currency-only updates, `405` on `/favicon.ico`).

The adversarial suite drives every lifecycle action from every status and checks that invalid moves return `409`/`403` and leave the stored record untouched. It also covers wrong-actor and cross-department access (read access is checked before lifecycle state, so `409` never leaks the status of an expense the caller cannot read), token expiry and revocation, `Authorization`-header precedence over the cookie, malformed and oversized bodies (the `413` response leaves the keep-alive connection usable), prototype-pollution keys, stored hostile text, exact budget/amount/date boundaries, `PATCH` null-versus-omitted semantics, RFC 4180 CSV quoting, persistence across a restart, and ingestion of `docs/` plus `docs/tickets.json` by the repository's requirements intake with zero warnings.

The browser suite needs the root dev dependencies (`npm install`) and the Playwright Chromium build (`npx playwright install chromium`). It boots `server.ts` as a child process with `PORT=0` and a temporary `DATA_DIR`, then signs in as each demo account and a newly registered employee. It covers login validation, demo-account fill, sign out and registration; draft creation with client-side validation and category cap hints; the receipt rule, edit, submit, withdraw, resubmit and delete with confirmation; manager approval, escalation and two rejections in a row; Finance final approval, the budget-exceeded banner, reimbursement and CSV download; drawer `404`/`403` error states; session expiry during export; hostile text rendered as text; search, filters, empty state and pagination; and the 390×844 mobile navigation without horizontal overflow. It also checks that an unknown or disallowed URL hash resets to the dashboard, that a requested view survives sign-in, that validation errors are announced, that toasts stay visible above an open dialog, that badges and queues count more than 100 expenses, and the documented layout, contrast, and focus rules. The run fails on any page error or application `console.error`. Chromium's own "Failed to load resource" log lines for intentional `4xx` API responses are allowed only when they are `4xx` responses from `/api/` routes.

---

## Documentation

- [Product Requirements Document](docs/PRD.md) — personas, roles, lifecycle, policy rules, budgets, acceptance criteria.
- [API Specification](docs/API.md) — every endpoint, query parameter, response shape, error code, and permission rule.
- [UI/UX Design Specification](docs/DESIGN.md) — visual system, screen-by-screen behavior, validation/error/empty states, accessibility.
- [Sprint 14 Tickets](docs/tickets.json) — eight sample tickets (`CL-101` to `CL-108`) representing current and upcoming work.

---

## Notes

- The demo credentials and seed data are for local exploration only. All email addresses use the reserved `example.test` domain.
- The server stores data in a single JSON file written atomically on each mutation. Session revocation on logout is held in memory and resets when the process restarts.
- Date rules and budget months are evaluated in UTC so behavior is identical across time zones.
