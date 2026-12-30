# ClearLedger — Product Requirements Document

**Product:** ClearLedger (Team Expense & Reimbursement Portal)  
**Document status:** Approved for the current release  
**Audience:** Product, Engineering, Design, QA, Finance Operations

---

## 1. Overview

ClearLedger is a self-service expense and reimbursement portal for small and mid-sized companies. Employees capture expenses as drafts, submit them for approval, and follow them through reimbursement. Managers review submissions from their department. Finance gives final approval to high-value expenses, enforces monthly department budgets at the moment of approval, issues reimbursements, and exports approved spend for accounting.

Most small companies track this process in spreadsheets and chat threads. That approach makes policy limits hard to enforce consistently, hides who approved what and when, and turns month-end reconciliation into a manual hunt for receipts. ClearLedger replaces the spreadsheet with a single shared ledger that applies policy rules automatically and keeps a complete audit trail on every expense.

The product is intentionally focused. It is a working web application with a REST API and a browser interface, not a full accounts-payable suite. Every rule in this document is enforced by the API so that the browser interface, API clients, and automated checks all observe the same behavior.

### 1.1 Goals

- Give employees a fast, predictable way to record an expense and know exactly what is required before it can be submitted.
- Give managers a clear approval queue scoped to their department, with guardrails that prevent self-approval and budget overruns.
- Give Finance a single place to review escalated expenses, track reimbursements, monitor department budgets, and export clean CSV data.
- Enforce spending policy consistently: amount limits, category caps, receipt requirements, the 90-day date window, dual approval above $1,000.00, and monthly department budget caps.
- Keep every change traceable through comments and an append-only audit timeline.

### 1.2 Non-goals

- Multi-currency support or foreign-exchange conversion. All expenses are in USD.
- Configurable approval chains beyond manager → Finance.
- Custom department or category administration in the UI.
- Receipt image uploads or OCR. Expenses carry a receipt reference string (`receiptRef`) instead.
- Single sign-on, password reset flows, and email notifications.
- Payment processing or payroll integration. Reimbursement marks an expense as paid and records a reference.

### 1.3 Release note: planned, not in this release

- Bulk reimbursement of approved expenses in the Finance Queue (`CL-107`) is planned and is not part of this release. In this release, Finance reimburses approved expenses one at a time.

---

## 2. Personas

### 2.1 Alice Chen — Employee (Engineering)

Alice buys team lunches, books travel, and expensifies software and office equipment. She wants to record an expense in under a minute, save incomplete items as drafts, and understand immediately if something is missing — for example, a receipt reference on a $50.00 meal — instead of finding out days later. She also wants to see where each of her submissions stands and what she needs to fix when something is rejected.

### 2.2 Bob Patel — Manager (Engineering)

Bob reviews submitted expenses from the Engineering team, a task he shares with Noah Bennett, the second Engineering manager. He needs a queue that shows him what is waiting, how much it costs, and who submitted it. He sometimes files his own expenses and must never be able to approve them; Noah decides on those. He also needs confidence that approving an expense will not silently push the department over its monthly budget.

### 2.3 Carol Rivera — Finance (Operations)

Carol is the final control point. She reviews expenses above $1,000.00 after manager approval, checks them against the department's remaining monthly budget, rejects items with clear reasons, and marks approved expenses as reimbursed. She also needs a CSV export of approved and reimbursed expenses for the accounting team, filtered by month when closing the books.

### 2.4 Noah Bennett — Manager (Engineering)

Noah is the second Engineering manager. Noah sees the same submitted Engineering expenses as Bob, and either of them can decide on a submitted expense from the team. Noah decides on the expenses that Bob files, and Bob decides on the expenses that Noah files.

### 2.5 Nadia Haddad — Manager (Operations)

Nadia manages the Operations department and decides on its submitted expenses, including the ones Carol files. Engineering and Design expenses are not visible to Nadia.

### 2.6 Secondary persona — New employee

A new employee registers with their name, work email, department, and a password of at least 10 characters. New accounts always receive the Employee role and are placed in the department chosen at registration.

---

## 3. Roles and Permissions

ClearLedger has three roles: `employee`, `manager`, and `finance`.

| Capability | Employee | Manager | Finance |
| --- | --- | --- | --- |
| Create a draft expense | Yes | Yes | Yes |
| Edit or delete a draft | Own only | Own only | Own only |
| Submit a draft | Own only | Own only | Own only |
| Withdraw a submitted expense back to draft | Own only | Own only | Own only |
| Reopen a rejected expense as a draft | Own only | Own only | Own only |
| View expenses | Own only | Own + same department | All departments |
| Approve a `submitted` expense | No | Same department, not own | No |
| Approve a `pending_finance` expense | No | No | Yes, not own |
| Reject a `submitted` expense | No | Same department, not own | No |
| Reject a `pending_finance` expense | No | No | Yes, not own |
| Mark an `approved` expense as reimbursed | No | No | Yes, including own |
| Comment on an expense | If it is readable | If it is readable | If it is readable |
| View department budget summaries | Yes | Yes | Yes |
| Export CSV of approved and reimbursed expenses | No | No | Yes |

### 3.1 Ownership and visibility rules

- **Employees** can only read their own expenses. Accessing another user's expense by ID returns `403 FORBIDDEN`, not `404`, so the API clearly communicates an authorization failure.
- **Managers** can read their own expenses and every expense whose `department` matches their own department. They cannot read expenses from other departments.
- **Finance** can read every expense across all departments.
- **Self-approval is forbidden for every role.** If the authenticated actor owns the expense, an approve attempt on a `submitted` or `pending_finance` expense returns `403 SELF_APPROVAL_FORBIDDEN`, even if the actor holds a manager or Finance role.
- Self-rejection is also forbidden and returns `403 FORBIDDEN`.
- Only the owner can edit, delete, submit, withdraw, or reopen an expense. Managers and Finance users cannot modify someone else's expense even though they may be able to read it.
- Read access is checked before any lifecycle rule. A user who cannot read an expense receives `403 FORBIDDEN` for every action on it (including approve and reject), so the API never reveals that expense's status through a `409 INVALID_STATE`.
- The department of an expense is always inherited from its creator and cannot be changed later through the API.

---

## 4. Expense Data Model

Every expense is stored with the following fields. All monetary values are integer cents to avoid floating-point rounding errors.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Server-generated identifier (`exp_` prefix). |
| `title` | string | 3 to 120 characters after trimming. |
| `merchant` | string | 2 to 80 characters after trimming. |
| `category` | enum | `meals`, `software`, `office`, `travel`, or `other`. |
| `amountCents` | integer | Whole cents, from `1` to `1000000`, subject to the category cap. |
| `currency` | string | Always `"USD"`. Any other currency is rejected. |
| `expenseDate` | string | Calendar date in `YYYY-MM-DD` format, validated against the date window. |
| `receiptRef` | string or null | Optional reference such as `RCPT-2041`; up to 80 characters; required to submit expenses of $50.00 or more. |
| `notes` | string | Optional context for the approver; up to 500 characters, stored without trimming. |
| `department` | enum | Inherited from the creator: `Engineering`, `Design`, or `Operations`. |
| `ownerId`, `ownerName`, `ownerEmail` | string | Snapshot of the creator at the time of creation. |
| `status` | enum | `draft`, `submitted`, `pending_finance`, `approved`, `rejected`, or `reimbursed`. |
| `rejectionReason` | string or null | Set when rejected; cleared when reopened. |
| `reimbursedAt` | ISO timestamp or null | Set when Finance marks the expense reimbursed. |
| `reimbursementRef` | string or null | Format `REIMB-<expense id>`, set on reimbursement. |
| `createdAt`, `updatedAt` | ISO timestamp | UTC timestamps maintained by the server. |
| `comments` | array | Chronological list of comments with author and timestamp. |
| `auditLog` | array | Chronological list of lifecycle events with actor and timestamp. |

### 4.1 Expense lifecycle

```
   draft            ── submit ───────────────────────────────► submitted
   submitted        ── withdraw ─────────────────────────────► draft
   submitted        ── approve (≤ $1,000.00, within budget) ─► approved
   submitted        ── approve (> $1,000.00) ────────────────► pending_finance
   submitted        ── reject ───────────────────────────────► rejected
   pending_finance  ── approve (Finance, within budget) ─────► approved
   pending_finance  ── reject (Finance) ─────────────────────► rejected
   rejected         ── reopen ───────────────────────────────► draft
   approved         ── reimburse (Finance) ──────────────────► reimbursed
```

| From | Action | Actor | To | Notes |
| --- | --- | --- | --- | --- |
| — | Create expense | Any authenticated user | `draft` | Department inherited from creator. |
| `draft` | Edit (`PATCH`) | Owner | `draft` | Re-validates all rules. |
| `draft` | Delete | Owner | (removed) | Permanently removed. |
| `draft` | Submit | Owner | `submitted` | Re-validates date window, category cap, and receipt requirement. |
| `submitted` | Withdraw | Owner | `draft` | Returns to editable draft. |
| `submitted` | Approve, amount ≤ $1,000.00 | Manager, same department, not owner | `approved` | Fails with `409 BUDGET_EXCEEDED` if the department monthly cap would be exceeded. |
| `submitted` | Approve, amount > $1,000.00 | Manager, same department, not owner | `pending_finance` | Budget is not checked at this step; Finance checks it on final approval. |
| `pending_finance` | Approve | Finance, not owner | `approved` | Fails with `409 BUDGET_EXCEEDED` if the cap would be exceeded. |
| `submitted` | Reject | Manager, same department, not owner | `rejected` | Requires a reason of at least 10 characters. |
| `pending_finance` | Reject | Finance, not owner | `rejected` | Requires a reason of at least 10 characters. |
| `rejected` | Reopen | Owner | `draft` | Clears `rejectionReason`. |
| `approved` | Reimburse | Finance | `reimbursed` | Sets `reimbursedAt` and `reimbursementRef`. |

Any transition attempted from a status that is not valid for that action returns `409 INVALID_STATE` (to a caller who can read the expense) and leaves the expense unchanged.

---

## 5. Policy Rules

These rules are enforced on the server for every create, update, and transition request. The browser interface mirrors the most important checks for fast feedback, but the server is always authoritative.

### 5.1 Amount bounds

- The minimum expense amount is **$0.01** (`1` cent).
- The maximum expense amount is **$10,000.00** (`1,000,000` cents), independent of category.
- `amountCents` must be a JSON integer. A missing value, zero, negative values, decimals, numeric strings, and values above `1,000,000` cents are rejected with `400 INVALID_AMOUNT`.

### 5.2 Category caps

Each category has a per-expense cap. A cap applies on create, on update, and again on submit.

| Category | Cap (cents) | Cap (USD) |
| --- | --- | --- |
| `meals` | 7,500 | $75.00 |
| `office` | 30,000 | $300.00 |
| `software` | 50,000 | $500.00 |
| `other` | 100,000 | $1,000.00 |
| `travel` | 250,000 | $2,500.00 |

- An expense **at** the cap is allowed (for example, a $75.00 meal).
- One cent over the cap is rejected with `400 CATEGORY_CAP_EXCEEDED`, including when a category is changed via `PATCH` so that the existing amount now exceeds the new category's cap.
- Because `other` is capped at $1,000.00, expenses above $1,000.00 that require dual approval will normally be in the `travel` category.

### 5.3 Receipt requirement

- A receipt reference is optional while an expense is in `draft`.
- Submitting an expense with `amountCents >= 5000` (**$50.00** or more) requires a non-empty, non-whitespace `receiptRef`. Otherwise submission fails with `400 RECEIPT_REQUIRED` and the expense stays in `draft`.
- Submitting an expense with `amountCents <= 4999` (**$49.99** or less) succeeds without a receipt reference.
- If a draft of $50.00 or more is submitted without a receipt, the user can edit the draft to add a receipt reference and then submit it.

### 5.4 Dual-approval threshold

- Submitted expenses with `amountCents <= 100000` (**$1,000.00** or less) are approved directly by a manager in the same department and move to `approved`.
- Submitted expenses with `amountCents > 100000` (**$1,000.01** or more) are escalated by the manager to `pending_finance`. A Finance user must then approve the expense before it becomes `approved`.
- Finance cannot approve an expense that is still `submitted`; only a manager in the same department can perform the first approval.
- The budget check happens at each point where an expense would become `approved`: manager approval for amounts of $1,000.00 or less, and Finance final approval for escalated expenses.

### 5.5 Date window

Expense dates are interpreted as calendar days in UTC.

- `expenseDate` must be a real calendar date in `YYYY-MM-DD` format (for example, `2026-02-30` is rejected with `400 INVALID_DATE`). A missing date is rejected with the same code.
- A date after the current UTC date is rejected with `400 FUTURE_DATE_NOT_ALLOWED`.
- A date earlier than 90 days before the current UTC date is rejected with `400 EXPENSE_TOO_OLD`. The boundary is inclusive: 90 days ago is allowed, 91 days ago is rejected.
- The window is enforced on create, on update, and again on submit. A draft created today that is submitted 91 days later fails with `EXPENSE_TOO_OLD`.

### 5.6 Monthly department budgets

Each department has a fixed monthly budget cap:

| Department | Monthly cap (cents) | Monthly cap (USD) |
| --- | --- | --- |
| Engineering | 500,000 | $5,000.00 |
| Design | 300,000 | $3,000.00 |
| Operations | 400,000 | $4,000.00 |

For a given department and month:

- **Committed** spend is the sum of `amountCents` for expenses in that department whose `expenseDate` falls in that month and whose status is `approved` or `reimbursed`.
- **Pending** spend is the sum of `amountCents` for expenses in that department and month whose status is `submitted` or `pending_finance`. Pending amounts do not reduce the remaining budget, but they are reported so Finance and managers can see future demand.
- **Remaining** budget is `capCents - committedCents`.
- The month used for the budget check is derived from the expense's own `expenseDate` (`expenseDate.slice(0, 7)`), not from the date of approval. An expense dated in the previous month counts against that previous month's budget.
- When an approval would make `committedCents + amountCents > capCents`, the request fails with `409 BUDGET_EXCEEDED` and the expense is left completely unchanged in its prior status (`submitted` or `pending_finance`), with no new audit entry and no change to `updatedAt`.
- An approval that brings committed spend exactly to the cap (`committedCents + amountCents == capCents`) is allowed.
- Drafts, submitted expenses, pending-finance expenses, and rejected expenses do not consume budget until they reach `approved`.

---

## 6. Listing, Filtering, and Budget Reporting

### 6.1 Expense listing

`GET /api/expenses` returns only expenses visible to the caller based on the role rules in section 3. It supports:

- `status`, `category`, and `department` exact-match filters.
- `search`: case-insensitive substring match against `title` or `merchant`.
- `minAmountCents` and `maxAmountCents`: inclusive bounds on `amountCents`. A minimum greater than the maximum is rejected with `400 VALIDATION_ERROR`.
- `page` (integer of at least 1, default 1) and `limit` (integer from 1 to 100, default 20). Invalid pagination values such as `limit=0`, `limit=101`, or a non-numeric value are rejected with `400 INVALID_PAGINATION`.
- A parameter with an empty value is treated as if it was not sent.
- Results are sorted by `createdAt` descending, then by `id` descending for deterministic ordering.

### 6.2 Department budget summaries

`GET /api/budgets?month=YYYY-MM` returns all three departments with `capCents`, `committedCents`, `pendingCents`, and `remainingCents` for the requested month. When `month` is omitted, the current UTC month is used. An invalid month returns `400 INVALID_MONTH`.

### 6.3 CSV export

- Only Finance can call `GET /api/expenses/export.csv`; all other roles receive `403 FORBIDDEN`.
- The export contains only expenses with status `approved` or `reimbursed`.
- An optional `month=YYYY-MM` filter limits rows to expenses whose `expenseDate` falls in that month.
- Columns are: `id,title,merchant,category,department,amount_usd,expense_date,status,owner_email,reimbursement_ref`.
- `amount_usd` is formatted with two decimal places and no currency symbol.
- The CSV is RFC 4180 compliant: fields containing commas, double quotes, carriage returns, or line breaks are wrapped in double quotes and embedded quotes are doubled. Rows are separated by CRLF.
- Rows are sorted by `expenseDate` ascending, then `createdAt` ascending, then `id` ascending.

---

## 7. Collaboration and Audit Trail

- Any authenticated user with read access to an expense can add a comment. Comments contain an `id`, `authorId`, `authorName`, `body`, and `createdAt`.
- A comment body must be between 1 and 500 characters after trimming. Empty or whitespace-only comments are rejected with `400 VALIDATION_ERROR`.
- Users without read access receive `403 FORBIDDEN` and cannot comment.
- Every lifecycle event appends an entry to `auditLog` with `id`, `at`, `actorId`, `actorName`, `action`, and `detail`. Actions include `created`, `updated`, `submitted`, `withdrawn`, `escalated`, `approved`, `rejected`, `reopened`, `reimbursed`, and `commented`.
- Audit entries are immutable from the API: there is no endpoint to edit or delete them.
- Deleting a draft removes the entire expense record, including its comments and audit history.

---

## 8. Authentication and Session Requirements

- Registration creates an Employee account with `email`, `password` (at least 10 characters), `name`, and `department` (`Engineering`, `Design`, or `Operations`). Email addresses are normalized to lowercase and must be unique; duplicates return `409 EMAIL_EXISTS`.
- Passwords are hashed with `scrypt` and a unique random salt per user. Plaintext passwords are never stored or returned.
- Login returns a signed session token in the response body and sets it in an `HttpOnly; SameSite=Lax; Path=/` cookie. API clients can send the same token as a bearer token in the `Authorization` header.
- When an `Authorization` header is present it is the only credential used: an invalid, expired, or revoked bearer token returns `401 UNAUTHENTICATED` even if a valid session cookie is also sent.
- Session tokens are signed with HMAC-SHA256 and expire after 7 days.
- Logout clears the session cookie, returns `204`, and revokes the presented token in memory so it cannot be reused.
- Unauthenticated requests to protected endpoints return `401 UNAUTHENTICATED`.

---

## 9. Non-Functional Requirements

- **Correctness:** All monetary calculations use integer cents. All date-window and budget-month calculations use UTC.
- **Persistence:** Application data is stored in `DATA_DIR/store.json` and written atomically (temporary file followed by rename) on every mutation. Missing stores are seeded automatically on first start.
- **Portability:** The server uses only Node.js built-in modules and runs directly from TypeScript source with no external runtime dependencies. The browser interface uses only local HTML, CSS, and JavaScript, with no fonts, scripts, or images loaded from external hosts.
- **Usability:** Every form field has a label. Labels are visible, except for the expense search field and the comment field, whose labels are available to screen readers only. Form errors are displayed both inline and in an accessible alert banner; the comment form has a single field and shows its error inline only, as an accessible alert. Status is communicated with text as well as color. Deleting a draft requires confirmation, and rejecting an expense requires a written reason. Approving and reimbursing act immediately, without a confirmation step.
- **Responsiveness:** The interface is usable on desktop widths and collapses to an off-canvas navigation drawer on smaller screens, with horizontally scrollable data tables.
- **Accessibility:** Dialogs use native `<dialog>` elements with focus management, navigation marks the current page, tables use proper headers, and budget bars expose progressbar semantics.

---

## 10. Acceptance Criteria Summary

The release is considered complete when all of the following hold:

1. A new employee can register, sign in, and sign out; duplicate registration returns `409 EMAIL_EXISTS`; invalid credentials return `401 INVALID_CREDENTIALS`.
2. Employees cannot see or comment on other users' expenses; managers see only their own plus same-department expenses; Finance sees all expenses.
3. A manager cannot approve their own expense (`403 SELF_APPROVAL_FORBIDDEN`), and non-Finance users cannot reimburse expenses or export CSV (`403 FORBIDDEN`).
4. `$0.00`, negative, non-integer, and over-$10,000.00 amounts are rejected with `400 INVALID_AMOUNT`.
5. `$49.99` submits without a receipt; `$50.00` without a receipt fails with `400 RECEIPT_REQUIRED`.
6. `$75.00` in `meals` is accepted; `$75.01` fails with `400 CATEGORY_CAP_EXCEEDED`; the same caps apply to the other categories.
7. `$1,000.00` is approved directly by a manager; `$1,000.01` moves to `pending_finance` and requires Finance approval.
8. Future dates fail with `400 FUTURE_DATE_NOT_ALLOWED`; a date 90 days ago is accepted; 91 days ago fails with `400 EXPENSE_TOO_OLD`.
9. Approving an expense that would push a department over its monthly cap fails with `409 BUDGET_EXCEEDED` and leaves the expense unchanged.
10. Withdraw, reject (reason at least 10 characters), reopen, edit, resubmit, and reimburse all follow the state table and write audit entries.
11. Filtering, search, pagination validation (`limit=101` returns `400 INVALID_PAGINATION`), budget summaries, comments, and RFC 4180 CSV export work as specified.
