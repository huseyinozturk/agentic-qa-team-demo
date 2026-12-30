# ClearLedger — REST API Specification

**Base URL (local default):** `http://localhost:3100`  
**Content type:** `application/json; charset=utf-8` for request and response bodies, except CSV export.  
**Authentication:** HMAC-SHA256 signed session token, accepted either as an `HttpOnly` cookie or as a bearer token in the `Authorization` header.

---

## 1. Conventions

### 1.1 Authentication

`POST /api/auth/register` and `POST /api/auth/login` return a session token in the JSON body and set it in a cookie:

```
Set-Cookie: cl_session=<token>; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800
```

Browser clients can rely on the cookie automatically. API clients can send the token from the JSON response on every request:

```
Authorization: Bearer <token>
```

If an `Authorization` header is sent, it alone authenticates the request and the cookie is ignored: a malformed, expired, or revoked bearer token returns `401 UNAUTHENTICATED` even when a valid session cookie is also present. Without an `Authorization` header, the cookie is used. A token is valid for 7 days and is signed with HMAC-SHA256. `POST /api/auth/logout` clears the cookie and revokes the presented tokens in server memory until they would have expired.

Endpoints marked **Auth: required** return `401 UNAUTHENTICATED` when no valid session is supplied.

### 1.2 Money and dates

- `amountCents` is always a JSON integer number of cents (`5000` = $50.00). String amounts, decimals, zero, and negative numbers are invalid.
- `currency` is always `"USD"`.
- `expenseDate` is a calendar date string in `YYYY-MM-DD` format, evaluated in UTC.
- `month` query parameters use `YYYY-MM`.
- A query parameter with an empty value (for example `?status=&month=`) is treated as if it was not sent. `search` is trimmed first, so a value of only spaces is also treated as not sent.
- All timestamps (`createdAt`, `updatedAt`, `reimbursedAt`, comment and audit timestamps) are ISO 8601 strings in UTC.

### 1.3 Error format

All errors use the same JSON envelope:

```json
{
  "error": "CATEGORY_CAP_EXCEEDED",
  "message": "Meals expenses are capped at $75.00 per expense.",
  "details": {
    "category": "meals",
    "capCents": 7500,
    "amountCents": 7501
  }
}
```

`details` is optional. Field-level validation errors include `details.fields`, a map of field names to human-readable messages:

```json
{
  "error": "VALIDATION_ERROR",
  "message": "Please correct the highlighted fields.",
  "details": {
    "fields": {
      "title": "Title must be between 3 and 120 characters.",
      "merchant": "Merchant must be between 2 and 80 characters."
    }
  }
}
```

### 1.4 Common status codes

| Status | Meaning |
| --- | --- |
| `200` | Success. |
| `201` | Resource created. |
| `204` | Success with no response body. |
| `400` | Validation or policy rule failure. |
| `401` | Missing/invalid session, or invalid login credentials. |
| `403` | Authenticated but not allowed to perform this action. |
| `404` | Resource or route not found. |
| `405` | HTTP method not allowed for this route (includes `Allow` header). |
| `409` | Conflict with current state or existing data. |
| `413` | Request body exceeds the 1 MB limit. |
| `500` | Unexpected server error. |

### 1.5 Error codes

| Code | HTTP | When it occurs |
| --- | --- | --- |
| `INVALID_JSON` | 400 | Body is not valid JSON, is not an object, or cannot be read. |
| `VALIDATION_ERROR` | 400 | Required fields other than `amountCents` and `expenseDate` are missing/invalid (those two return their own codes), an unknown filter value or an inverted amount range was supplied, a comment/notes/reason value is too long, or no updatable fields were sent. |
| `INVALID_AMOUNT` | 400 | `amountCents` is missing or is not an integer between `1` and `1000000`. |
| `INVALID_CURRENCY` | 400 | `currency` was supplied and is not `"USD"`. |
| `CATEGORY_CAP_EXCEEDED` | 400 | Amount exceeds the cap for its category. |
| `RECEIPT_REQUIRED` | 400 | Submitting an expense of $50.00 or more without a non-empty `receiptRef`. |
| `INVALID_DATE` | 400 | `expenseDate` is missing, malformed, or not a real calendar date. |
| `FUTURE_DATE_NOT_ALLOWED` | 400 | `expenseDate` is later than today (UTC). |
| `EXPENSE_TOO_OLD` | 400 | `expenseDate` is earlier than 90 days before today (UTC). |
| `REJECTION_REASON_TOO_SHORT` | 400 | Reject reason is missing or under 10 characters after trimming. |
| `INVALID_PAGINATION` | 400 | `page` or `limit` is malformed or out of range. |
| `INVALID_MONTH` | 400 | `month` is not a valid `YYYY-MM` value. |
| `BAD_REQUEST` | 400 | Invalid request URL or expense identifier encoding. |
| `EMAIL_EXISTS` | 409 | Registration email is already in use. |
| `INVALID_STATE` | 409 | The requested transition is not allowed from the expense's current status (returned only to callers who can read the expense). |
| `BUDGET_EXCEEDED` | 409 | Approval would push committed department spend over the monthly cap. |
| `INVALID_CREDENTIALS` | 401 | Login email/password combination is incorrect. |
| `UNAUTHENTICATED` | 401 | Missing, malformed, expired, or revoked session. |
| `SELF_APPROVAL_FORBIDDEN` | 403 | Actor attempted to approve an expense they own. |
| `FORBIDDEN` | 403 | Actor lacks the role, department, ownership, or read access required. A caller without read access receives this before any state rule, so the expense's status is not disclosed. |
| `NOT_FOUND` | 404 | Expense or route does not exist. |
| `METHOD_NOT_ALLOWED` | 405 | Wrong HTTP method for a known route. |
| `PAYLOAD_TOO_LARGE` | 413 | Request body exceeds 1 MB. |
| `INTERNAL_ERROR` | 500 | Unexpected server failure. |

---

## 2. Object Shapes

### 2.1 Public user

```json
{
  "id": "usr_5f2c1a9b7d3e4c60",
  "email": "alice@example.test",
  "name": "Alice Chen",
  "role": "employee",
  "department": "Engineering",
  "createdAt": "2026-12-01T09:00:00.000Z"
}
```

`role` is one of `employee`, `manager`, `finance`. `department` is one of `Engineering`, `Design`, `Operations`. Password hashes and salts are never returned.

### 2.2 Expense

```json
{
  "id": "exp_8a7c2e4f19b0d635",
  "title": "Ergonomic keyboard",
  "merchant": "DeskWorks Supply",
  "category": "office",
  "amountCents": 18900,
  "currency": "USD",
  "expenseDate": "2026-12-17",
  "receiptRef": "RCPT-2012",
  "notes": "Split ergonomic keyboard recommended after desk setup review.",
  "department": "Engineering",
  "ownerId": "usr_5f2c1a9b7d3e4c60",
  "ownerName": "Alice Chen",
  "ownerEmail": "alice@example.test",
  "status": "approved",
  "rejectionReason": null,
  "reimbursedAt": null,
  "reimbursementRef": null,
  "createdAt": "2026-12-17T08:00:00.000Z",
  "updatedAt": "2026-12-19T10:00:00.000Z",
  "comments": [],
  "auditLog": [
    {
      "id": "aud_1b2c3d4e5f607182",
      "at": "2026-12-17T08:00:00.000Z",
      "actorId": "usr_5f2c1a9b7d3e4c60",
      "actorName": "Alice Chen",
      "action": "created",
      "detail": "Draft expense created."
    }
  ]
}
```

`status` values: `draft`, `submitted`, `pending_finance`, `approved`, `rejected`, `reimbursed`.

### 2.3 Comment

```json
{
  "id": "cmt_77aa88bb99cc00dd",
  "authorId": "usr_5f2c1a9b7d3e4c60",
  "authorName": "Alice Chen",
  "body": "Receipt attached for the client dinner.",
  "createdAt": "2026-12-20T16:30:00.000Z"
}
```

---

## 3. Endpoints

### 3.1 Health

#### `GET /api/health`

No authentication. Returns:

```json
{ "ok": true, "service": "clearledger" }
```

Status `200`.

---

### 3.2 Authentication

#### `POST /api/auth/register`

Creates an `employee` account and signs the user in immediately.

**Request body**

| Field | Type | Rules |
| --- | --- | --- |
| `email` | string | Required; trimmed and lowercased; valid email format; must not already exist. |
| `password` | string | Required; at least 10 characters and at most 200 characters. |
| `name` | string | Required; 2 to 80 characters after trimming. |
| `department` | string | Required; `Engineering`, `Design`, or `Operations`. |

**Response `201`** — `Set-Cookie` is included.

```json
{
  "token": "<session-token>",
  "user": { "id": "usr_...", "email": "dana@example.test", "name": "Dana Okafor", "role": "employee", "department": "Engineering", "createdAt": "..." }
}
```

**Errors:** `400 VALIDATION_ERROR` (with `details.fields`), `400 INVALID_JSON`, `409 EMAIL_EXISTS`.

---

#### `POST /api/auth/login`

**Request body:** `{ "email": "alice@example.test", "password": "..." }`

Email is trimmed and lowercased. Any missing, unknown, or incorrect credentials return `401 INVALID_CREDENTIALS` with the same generic message.

**Response `200`** — `Set-Cookie` is included.

```json
{
  "token": "<session-token>",
  "user": { "id": "usr_...", "email": "alice@example.test", "name": "Alice Chen", "role": "employee", "department": "Engineering", "createdAt": "..." }
}
```

**Errors:** `400 INVALID_JSON`, `401 INVALID_CREDENTIALS`.

---

#### `POST /api/auth/logout`

No authentication required. Revokes the valid session tokens presented in the request (Authorization header and/or cookie) in server memory and clears the cookie. Revocations are kept until the token's own expiry and are lost when the server restarts.

**Response `204`** — no body.

```
Set-Cookie: cl_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0
```

---

#### `GET /api/auth/me`

**Auth: required.**

**Response `200`:**

```json
{ "user": { "id": "usr_...", "email": "alice@example.test", "name": "Alice Chen", "role": "employee", "department": "Engineering", "createdAt": "..." } }
```

**Errors:** `401 UNAUTHENTICATED`.

---

### 3.3 Expenses

#### `GET /api/expenses`

**Auth: required.** Returns expenses visible to the caller:

- `employee`: own expenses only.
- `manager`: own expenses plus all expenses in the manager's department.
- `finance`: all expenses.

**Query parameters**

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `status` | enum | — | Exact status match. Must be a valid status or `400 VALIDATION_ERROR`. |
| `category` | enum | — | Exact category match. Must be a valid category or `400 VALIDATION_ERROR`. |
| `department` | enum | — | Exact department match. Must be a valid department or `400 VALIDATION_ERROR`. |
| `search` | string | — | Case-insensitive substring match on `title` or `merchant`. |
| `minAmountCents` | integer ≥ 0 | — | Inclusive lower bound on `amountCents`. Non-integer/negative values return `400 VALIDATION_ERROR`. |
| `maxAmountCents` | integer ≥ 0 | — | Inclusive upper bound on `amountCents`. When both bounds are sent, `minAmountCents` greater than `maxAmountCents` returns `400 VALIDATION_ERROR`. |
| `page` | integer ≥ 1 | `1` | 1-based page number. |
| `limit` | integer 1–100 | `20` | Page size. `0`, `101`, decimals, or non-numeric values return `400 INVALID_PAGINATION`. |

Results are sorted by `createdAt` descending, then `id` descending.

**Response `200`:**

```json
{
  "items": [ /* Expense objects */ ],
  "total": 42,
  "page": 1,
  "limit": 20
}
```

`total` is the number of expenses matching the filters and caller visibility before pagination. A page beyond the last page returns `items: []` with the same `total`.

**Errors:** `400 INVALID_PAGINATION`, `400 VALIDATION_ERROR`, `401 UNAUTHENTICATED`.

---

#### `POST /api/expenses`

**Auth: required.** Creates a new expense in `draft` status owned by the caller.

**Request body**

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `title` | string | Yes | 3–120 characters after trimming. |
| `merchant` | string | Yes | 2–80 characters after trimming. |
| `category` | enum | Yes | `meals`, `software`, `office`, `travel`, or `other`. |
| `amountCents` | integer | Yes | `1` to `1000000`, and no more than the category cap. A missing value returns `400 INVALID_AMOUNT`. |
| `currency` | string | No | Defaults to `"USD"`; any other value returns `400 INVALID_CURRENCY`. |
| `expenseDate` | string | Yes | Valid `YYYY-MM-DD`, not in the future, not older than 90 days. A missing value returns `400 INVALID_DATE`. |
| `receiptRef` | string or null | No | Trimmed; empty/whitespace becomes `null`; maximum 80 characters. Not required for drafts. |
| `notes` | string or null | No | Maximum 500 characters. Stored exactly as sent, without trimming; `null` or a missing value becomes `""`. |

The server sets `id`, `currency: "USD"`, `department` (caller's department), `ownerId`, `ownerName`, `ownerEmail`, `status: "draft"`, `rejectionReason: null`, `reimbursedAt: null`, `reimbursementRef: null`, `createdAt`, `updatedAt`, `comments: []`, and the initial `auditLog` entry (`action: "created"`). Client-supplied values for these server-managed fields are ignored.

**Validation precedence:** `INVALID_AMOUNT` → `INVALID_CURRENCY` → `VALIDATION_ERROR` (aggregated fields) → `INVALID_DATE` / `FUTURE_DATE_NOT_ALLOWED` / `EXPENSE_TOO_OLD` → `CATEGORY_CAP_EXCEEDED`.

**Response `201`:** the created Expense object.

**Errors:** `400 INVALID_AMOUNT`, `400 INVALID_CURRENCY`, `400 VALIDATION_ERROR`, `400 INVALID_DATE`, `400 FUTURE_DATE_NOT_ALLOWED`, `400 EXPENSE_TOO_OLD`, `400 CATEGORY_CAP_EXCEEDED`, `400 INVALID_JSON`.

---

#### `GET /api/expenses/:id`

**Auth: required.** The caller must have read access under the role rules. Finance can read every expense; a manager can read own and same-department expenses; an employee can read only their own.

**Response `200`:** the Expense object.

**Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN` (no read access), `404 NOT_FOUND`.

---

#### `PATCH /api/expenses/:id`

**Auth: required.** Owner only, and only while `status === "draft"`.

**Request body:** any non-empty subset of `title`, `merchant`, `category`, `amountCents`, `expenseDate`, `receiptRef`, `notes`. `currency` is not an updatable field: next to an updatable field, `"USD"` is accepted and changes nothing; any other value returns `400 INVALID_CURRENCY`. Other fields (for example `status`, `department`, `ownerId`) are not updatable. If no updatable field is present, the request fails with `400 VALIDATION_ERROR`, also when the body contains only `currency: "USD"`. Sending `receiptRef: null` or `notes: null` clears that field.

Ownership and the `draft` status are checked before the body is read, so a caller who may not edit the expense receives `403` or `409` even when the JSON is malformed.

The merged resulting expense is re-validated in full: amount bounds, field lengths, date window (even if `expenseDate` was not changed), and category cap against the resulting category and amount. Validation precedence is the same as for `POST /api/expenses` (for example, an invalid `amountCents` is reported before an invalid `currency`).

**Response `200`:** the updated Expense object; an `updated` audit entry is appended listing the updated fields.

**Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN` (not owner), `404 NOT_FOUND`, `409 INVALID_STATE` (not a draft), `400 INVALID_JSON`, `400 INVALID_AMOUNT`, `400 INVALID_CURRENCY`, `400 VALIDATION_ERROR`, `400 CATEGORY_CAP_EXCEEDED`, `400 INVALID_DATE`, `400 FUTURE_DATE_NOT_ALLOWED`, `400 EXPENSE_TOO_OLD`.

---

#### `DELETE /api/expenses/:id`

**Auth: required.** Owner only, and only while `status === "draft"`.

**Response `204`:** no body. The expense, its comments, and its audit history are removed.

**Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN` (not owner), `404 NOT_FOUND`, `409 INVALID_STATE` (not a draft).

---

#### `POST /api/expenses/:id/submit`

**Auth: required.** Owner only. `draft → submitted`. No request body is required.

Re-validates in order:

1. Date window (`INVALID_DATE`, `FUTURE_DATE_NOT_ALLOWED`, `EXPENSE_TOO_OLD`).
2. Category cap (`CATEGORY_CAP_EXCEEDED`).
3. Receipt requirement: if `amountCents >= 5000`, `receiptRef` must be non-empty (`RECEIPT_REQUIRED`).

**Response `200`:** the updated Expense object with `status: "submitted"` and a `submitted` audit entry.

**Errors:** `401`, `403 FORBIDDEN` (not owner), `404 NOT_FOUND`, `409 INVALID_STATE` (not a draft), `400` codes listed above.

---

#### `POST /api/expenses/:id/withdraw`

**Auth: required.** Owner only. `submitted → draft`. No request body required.

**Response `200`:** updated Expense object with a `withdrawn` audit entry.

**Errors:** `401`, `403 FORBIDDEN` (not owner), `404 NOT_FOUND`, `409 INVALID_STATE` (not submitted).

---

#### `POST /api/expenses/:id/reopen`

**Auth: required.** Owner only. `rejected → draft`. Clears `rejectionReason` to `null`. No request body required.

**Response `200`:** updated Expense object with a `reopened` audit entry.

**Errors:** `401`, `403 FORBIDDEN` (not owner), `404 NOT_FOUND`, `409 INVALID_STATE` (not rejected).

---

#### `POST /api/expenses/:id/approve`

**Auth: required.** No request body required.

Evaluation order:

1. If the caller cannot read the expense (see `GET /api/expenses/:id`) → `403 FORBIDDEN`. This check comes first so the expense's status is never disclosed to a caller without read access.
2. If `status` is neither `submitted` nor `pending_finance` → `409 INVALID_STATE`.
3. If the caller owns the expense → `403 SELF_APPROVAL_FORBIDDEN` (applies to every role).
4. If `status === "submitted"`:
   - Caller must be a `manager` in the expense's department; otherwise `403 FORBIDDEN`.
   - If `amountCents > 100000` ($1,000.01 or more): status becomes `pending_finance`; an `escalated` audit entry is appended. **No budget check is performed at this step.**
   - If `amountCents <= 100000` ($1,000.00 or less): the department monthly budget for `expenseDate.slice(0, 7)` is checked. If `committedCents + amountCents > capCents`, returns `409 BUDGET_EXCEEDED` with `details: { department, month, capCents, committedCents, remainingCents, amountCents }` and leaves the expense unchanged. Otherwise status becomes `approved` with an `approved` audit entry.
5. If `status === "pending_finance"`:
   - Caller must be `finance`; otherwise `403 FORBIDDEN`.
   - The monthly budget check runs against `expenseDate.slice(0, 7)`; over-budget returns `409 BUDGET_EXCEEDED` and leaves the expense unchanged in `pending_finance`.
   - Otherwise status becomes `approved` with an `approved` audit entry.

**Response `200`:** the updated Expense object.

**Errors:** `401 UNAUTHENTICATED`, `403 SELF_APPROVAL_FORBIDDEN`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409 INVALID_STATE`, `409 BUDGET_EXCEEDED`.

---

#### `POST /api/expenses/:id/reject`

**Auth: required.**

**Request body:** `{ "reason": "Missing itemized receipt" }`

Evaluation order:

1. A caller without read access receives `403 FORBIDDEN` before any other check (the status is not disclosed).
2. The body must be valid JSON; otherwise `400 INVALID_JSON`, whatever the status of the expense is.
3. `status` must be `submitted` or `pending_finance`; otherwise `409 INVALID_STATE`.
4. Self-rejection returns `403 FORBIDDEN`.
5. On `submitted`: caller must be a `manager` in the same department. On `pending_finance`: caller must be `finance`. Otherwise `403 FORBIDDEN`.
6. `reason` is trimmed and must be between 10 and 500 characters. Missing or shorter values return `400 REJECTION_REASON_TOO_SHORT`; values over 500 characters return `400 VALIDATION_ERROR`.

On success, `status` becomes `rejected`, `rejectionReason` stores the trimmed reason, and a `rejected` audit entry is appended.

**Response `200`:** the updated Expense object.

**Errors:** `401 UNAUTHENTICATED`, `400 INVALID_JSON`, `400 REJECTION_REASON_TOO_SHORT`, `400 VALIDATION_ERROR`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409 INVALID_STATE`.

---

#### `POST /api/expenses/:id/reimburse`

**Auth: required.** No request body required.

- Caller must have the `finance` role; otherwise `403 FORBIDDEN`. Finance can reimburse every approved expense, including one it owns.
- Expense must be `approved`; otherwise `409 INVALID_STATE`.

On success:

- `status` becomes `"reimbursed"`.
- `reimbursedAt` is set to the current UTC ISO timestamp.
- `reimbursementRef` is set to `REIMB-<expense id>`.
- A `reimbursed` audit entry is appended.

**Response `200`:** the updated Expense object.

**Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409 INVALID_STATE`.

---

#### `POST /api/expenses/:id/comments`

**Auth: required.** Caller must have read access to the expense.

**Request body:** `{ "body": "Approved for the client engagement." }`

`body` is trimmed and must be 1 to 500 characters. Read access is checked first, then the JSON body (`400 INVALID_JSON`), then the comment text (`400 VALIDATION_ERROR`). An expense accepts comments in every status.

**Response `201`:**

```json
{ "comment": { "id": "cmt_...", "authorId": "usr_...", "authorName": "Bob Patel", "body": "Approved for the client engagement.", "createdAt": "..." } }
```

The comment is appended to the expense's `comments` array, `updatedAt` is refreshed, and a `commented` audit entry is recorded.

**Errors:** `401 UNAUTHENTICATED`, `400 INVALID_JSON`, `400 VALIDATION_ERROR`, `403 FORBIDDEN` (no read access), `404 NOT_FOUND`.

---

### 3.4 Budgets

#### `GET /api/budgets`

**Auth: required** (any role). No visibility restriction applies to budget summaries.

**Query parameters**

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `month` | string | Current UTC `YYYY-MM` | Month to summarize. Invalid values return `400 INVALID_MONTH`. |

**Response `200`:**

```json
{
  "month": "2026-12",
  "budgets": [
    {
      "department": "Engineering",
      "month": "2026-12",
      "capCents": 500000,
      "committedCents": 25325,
      "pendingCents": 194900,
      "remainingCents": 474675
    },
    {
      "department": "Design",
      "month": "2026-12",
      "capCents": 300000,
      "committedCents": 0,
      "pendingCents": 0,
      "remainingCents": 300000
    },
    {
      "department": "Operations",
      "month": "2026-12",
      "capCents": 400000,
      "committedCents": 0,
      "pendingCents": 0,
      "remainingCents": 400000
    }
  ]
}
```

- `committedCents` = sum of `approved` + `reimbursed` expenses in that department and month.
- `pendingCents` = sum of `submitted` + `pending_finance` expenses in that department and month.
- `remainingCents` = `capCents - committedCents`.
- Month membership is based on `expenseDate.slice(0, 7)`.
- All three departments are always returned, in the order `Engineering`, `Design`, `Operations`.

**Errors:** `401 UNAUTHENTICATED`, `400 INVALID_MONTH`.

---

### 3.5 CSV Export

#### `GET /api/expenses/export.csv`

**Auth: required; Finance role only.** Other roles receive `403 FORBIDDEN`. The route is matched before the `/api/expenses/:id` route.

**Query parameters**

| Parameter | Type | Description |
| --- | --- | --- |
| `month` | `YYYY-MM` | Optional. When supplied, only expenses whose `expenseDate` falls in this month are exported. Invalid values return `400 INVALID_MONTH`. |

**Included rows:** expenses with status `approved` or `reimbursed` only. Rows are sorted by `expenseDate` ascending, then `createdAt` ascending, then `id` ascending.

**Response `200` headers**

```
Content-Type: text/csv; charset=utf-8
Content-Disposition: attachment; filename="clearledger-expenses-<month-or-all>.csv"
```

**Columns (in order):**

`id,title,merchant,category,department,amount_usd,expense_date,status,owner_email,reimbursement_ref`

- `amount_usd` uses two decimal places and no currency symbol (for example `189.00`).
- `owner_email` is resolved from the owning user account (falling back to the stored snapshot).
- `reimbursement_ref` is empty when the expense has not been reimbursed.
- Fields are escaped per RFC 4180: any field containing a comma, double quote, carriage return, or line feed is enclosed in double quotes, and embedded double quotes are doubled. Rows are terminated with CRLF (`\r\n`), including the header row.

**Example:**

```csv
id,title,merchant,category,department,amount_usd,expense_date,status,owner_email,reimbursement_ref
exp_8a7c2e4f19b0d635,Ergonomic keyboard,DeskWorks Supply,office,Engineering,189.00,2026-12-17,approved,alice@example.test,
exp_2d9e1f0a3b4c5d6e,"Lunch, ""client"" review","Cafe ""Ola"", Downtown",meals,Engineering,30.00,2026-12-20,approved,alice@example.test,
```

**Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN`, `400 INVALID_MONTH`.

---

### 3.6 Static Web Interface

| Method | Path | Response |
| --- | --- | --- |
| `GET` / `HEAD` | `/` or `/index.html` | `200` `text/html; charset=utf-8` — single-page ClearLedger application. |
| `GET` / `HEAD` | `/styles.css` | `200` `text/css; charset=utf-8` — application styles. |
| `GET` / `HEAD` | `/app.js` | `200` `text/javascript; charset=utf-8` — application logic (ES module). |
| `GET` / `HEAD` | `/favicon.ico` | `204` no body. |

Other methods on these paths return `405 METHOD_NOT_ALLOWED`. All responses include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and a Content-Security-Policy that restricts resources to the same origin.

---

## 4. Visibility and Action Matrix

| Action | Employee | Manager | Finance |
| --- | --- | --- | --- |
| List / read own expense | Yes | Yes | Yes |
| Read another user's expense | `403` | Same department only, else `403` | Yes |
| Create draft | Yes | Yes | Yes |
| Edit / delete draft | Own only | Own only | Own only |
| Submit / withdraw / reopen | Own only | Own only | Own only |
| Approve `submitted` | `403` | Same department and not owner, else `403` | `403` |
| Approve `pending_finance` | `403` | `403` | Not owner, else `403 SELF_APPROVAL_FORBIDDEN` |
| Reject `submitted` | `403` | Same department and not owner, else `403` | `403` |
| Reject `pending_finance` | `403` | `403` | Not owner, else `403` |
| Reimburse `approved` | `403` | `403` | Yes, including own |
| Comment | Readable expenses only | Readable expenses only | Any expense |
| View budgets | Yes | Yes | Yes |
| Export CSV | `403` | `403` | Yes |
