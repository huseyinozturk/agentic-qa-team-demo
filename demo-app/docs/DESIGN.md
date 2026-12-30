# ClearLedger — UI/UX Design Specification

**Scope:** Browser application served at `/` from `demo-app/public/` (HTML, CSS, and a single ES module; no external assets or runtime dependencies).  
**Audience:** Design, Frontend Engineering, QA.

---

## 1. Design Principles

1. **Clarity over decoration.** Every screen answers three questions quickly: what needs my attention, what can I do next, and what are the limits? Numbers use tabular figures and consistent currency formatting: a dollar sign, thousands separators, and always two decimals (`$1,234.56`, `$1,000.00`).
2. **Policy is visible before it blocks you.** Category caps, the receipt threshold, date-window bounds, and the dual-approval threshold are shown as hints near the fields and actions they affect. Server errors are always surfaced in plain language.
3. **Role-aware, not role-cluttered.** Navigation only shows sections a role can use. Each role lands on a dashboard tailored to its work, and the detail drawer only offers actions the current user can actually perform.
4. **Calm, trustworthy visual language.** A slate and indigo palette keeps dense financial data readable. Status is always written out as text and paired with a color, never communicated by color alone.
5. **Progressive disclosure.** Lists stay scannable; full context (receipt, notes, comments, audit history, actions) lives in a slide-over detail drawer. Creation and editing happen in focused modals.

---

## 2. Visual System

### 2.1 Color palette

| Token | Value | Usage |
| --- | --- | --- |
| Background | `#f4f5f9` | Application canvas and authentication form side. |
| Surface | `#ffffff` | Panels, cards, tables, dialogs. |
| Surface secondary | `#f8fafc` / `#f2f4f7` | Table headers, metadata and notes boxes, action panels, queue rows, draft pills. |
| Border | `#e4e7ec` / `#d0d5dd` | Dividers and input outlines. |
| Text | `#101828` | Headings and primary values. |
| Text secondary | `#475467` | Body copy and field labels. |
| Text muted | `#667085` | Hints, placeholders, metadata, timestamps, table secondary lines. |
| Primary indigo | `#4f46e5` (hover `#4338ca`) | Primary buttons, navigation badges, start of the progress fill gradient (`#4f46e5 → #6366f1`). |
| Accent indigo | `#6366f1` | Focus outlines, end of the progress fill gradient, and, at reduced opacity, the gradient behind the active navigation item. |
| Auth gradient | `#151332 → #24205e → #3730a3` | Left brand panel on the sign-in screen. |
| Success green | `#027a48` on `#ecfdf3` | Approved status. The green alone is the background of success buttons and the left border of success toasts. |
| Pending amber | `#b54708` / `#f59e0b` on `#fffaeb` | Pending-finance status and pending budget segment. |
| Submitted blue | `#175cd3` on `#eff8ff` | Submitted status. |
| Rejected red | `#b42318` / `#d92d20` on `#fef3f2` | Rejected status, error alerts, destructive actions. |
| Reimbursed indigo | `#4338ca` on `#eef2ff` | Reimbursed status. The reimbursement callout uses `#3730a3` text on the same background, and empty-state icons use `#4f46e5`. |

### 2.2 Typography

- System font stack: `ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif`. No web fonts are loaded.
- Monospace stack for identifiers such as receipt references and reimbursement references: `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace`.
- Base body size 14 px with 1.5 line height. View titles are 24 px bold with tighter letter spacing (21 px at 520 px and below); top-bar title is 17 px; panel titles 15.5 px; KPI values 27 px; drawer amount 30 px. Table headers are 11 px uppercase with 0.05em tracking.

### 2.3 Shape, elevation, and spacing

- Radii: 8 px inputs and buttons (7 px small buttons), 10 px alerts and callouts, 11 px toasts, 12 px cards and panels, 16 px modals, 20 px auth card (16 px at 520 px and below), and fully rounded status pills, role chips, and badges. The detail drawer has square corners.
- Shadows: subtle single-layer shadow for cards (`--shadow-xs`) through layered elevation for modals (`--shadow-xl`). The detail drawer casts a wide shadow to its left (`-16px 0 48px rgba(15, 23, 42, 0.22)`).
- Content max width 1320 px, centered, with 30 px horizontal padding on desktop (18 px at 980 px and below).
- Vertical rhythm: 20 px between views/sections, 16 px between KPI cards, 12–16 px between form fields.

### 2.4 Icons and imagery

- All icons are inline SVG using `currentColor`, drawn with a rounded stroke of 1.8 to 2 view-box units. The only exceptions are the arrow of select controls in the stylesheet and the document favicon.
- The colored dots in the budget legend, the status pills, and the sign-in preview are CSS swatches, not icons.
- No raster images, external icon fonts, or remote assets. The favicon is an inline data-URI SVG.
- The sign-in brand panel uses CSS gradients, a CSS grid texture, and a decorative budget preview built from HTML/CSS.

---

## 3. Information Architecture and Navigation

### 3.1 Role-based navigation

The left sidebar shows the ClearLedger brand, a "Workspace" section label, and navigation items:

| Navigation item | Employee | Manager | Finance |
| --- | --- | --- | --- |
| Dashboard | Yes | Yes | Yes |
| Expenses list (label adapts: "My Expenses", "Team Expenses", "All Expenses") | Yes | Yes | Yes |
| Approval Queue (with pending count badge) | — | Yes | — |
| Finance Queue (with action count badge) | — | — | Yes |

- Navigation items are native `<button>` controls, not links. Activating one switches the view and updates the URL hash.
- The active item receives `aria-current="page"` and a translucent indigo gradient background.
- Badges show actionable item counts: for managers, submitted expenses in their department that they do not own; for Finance, the sum of `pending_finance` and `approved` expenses. Counts cover every matching expense, including those beyond the first page of API results. Badges hide when the count is zero.
- The sidebar footer shows the signed-in user's avatar initials, name, role, and department, plus a full-width **Sign out** button.
- Navigation is reflected in the URL hash (`#/dashboard`, `#/expenses`, `#/approvals`, `#/finance`) so refreshing keeps the user on the same section. A hash that is unknown or that the role cannot access opens Dashboard, and the URL hash is reset to `#/dashboard`, also when Dashboard is already open. Signing out and an expired session remove the hash.

### 3.2 Application shell

- **Top bar:** sticky, translucent white with a bottom border. Left side has a hamburger button (980 px and below), the current page title, and a one-line context subtitle (see the table below). Right side shows a role chip (hidden at 520 px and below) and the user's name with department (hidden at 720 px and below).
- **Main content:** a `<main>` landmark with `tabindex="-1"` so focus can be moved programmatically. A global error banner (`role="alert"`) appears at the top of it when Dashboard fails to load; the other views have their own banner (see section 4.10).
- **Dialogs:** the New/Edit Expense modal, the expense detail drawer, the Reject modal, and the confirmation modal are native `<dialog>` elements opened with `showModal()`. The browser supplies focus containment, top-layer stacking, and Escape-to-close behavior.

Page title and context subtitle per view:

| View | Role | Title | Subtitle |
| --- | --- | --- | --- |
| Dashboard | Employee | "Dashboard" | "Your expenses, approvals, and department budgets" |
| Dashboard | Manager | "Dashboard" | "Your team's expenses, approvals, and budgets" |
| Dashboard | Finance | "Dashboard" | "Company-wide spending, budgets, and finance actions" |
| Expenses list | Employee | "My Expenses" | "Your drafts, submissions, and reimbursements" |
| Expenses list | Manager | "Team Expenses" | "Your expenses and <Department> submissions" |
| Expenses list | Finance | "All Expenses" | "Every expense across all departments" |
| Approval Queue | Manager | "Approval Queue" | "<Department> expenses waiting for a decision" |
| Finance Queue | Finance | "Finance Queue" | "Final approvals, reimbursements, and CSV exports" |

### 3.3 Responsive behavior

| Breakpoint | Behavior |
| --- | --- |
| Above 1180 px | Two-column dashboard grid (budgets + queue panel); four KPI cards per row; full brand panel and preview on sign-in. |
| 981–1180 px | Dashboard stacks to one column; KPI cards 2×2; sign-in preview card hidden while the brand column remains. |
| 980 px and below | Sign-in brand panel hidden and a compact brand mark appears inside the auth card; sidebar becomes an off-canvas drawer opened by the hamburger button with a dimmed backdrop; horizontal content padding drops to 18 px. |
| 720 px and below | KPI cards and summary stats stack in one column; the user's name in the top bar hides; modal form grid becomes single-column; drawer metadata becomes single-column; tables scroll horizontally inside their panel. |
| 520 px and below | Auth card padding tightens; demo account rows stack; role chip in top bar hides; view titles shrink to 21 px. |

---

## 4. Screen Specifications

### 4.1 Sign In / Create Account

**Purpose:** Authenticate returning users, register new employees, and let reviewers explore quickly with seeded demo accounts.

**Layout:** Two-panel split screen. The left panel is a dark indigo gradient containing the ClearLedger logo, an eyebrow label, a large headline ("Spend clearly. Approve quickly. Close the books calmly."), a short description, three feature highlights with check icons, and a decorative budget preview card showing sample expense rows and statuses. The right panel holds a white rounded auth card.

**Auth card contents (top to bottom):**

1. Compact brand mark (mobile only).
2. Segmented tabs: **Sign in** and **Create account** (`role="tablist"`, each tab has `aria-selected`). Switching tabs clears banners and field errors.
3. An error alert banner (`role="alert"`) hidden unless there is an error.
4. **Sign in form:** Work email (type `email`, `autocomplete="email"`), Password (`autocomplete="current-password"`), full-width primary **Sign in** button. Submitting shows a loading label "Signing in..." and disables the button.
5. **Create account form (hidden until the second tab is selected):** Full name (`maxlength=80`), Work email, Department select (`Engineering`, `Design`, `Operations`), Password with the hint "Use at least 10 characters.", and a full-width primary **Create account** button.
6. **Demo accounts helper card:** Title "Explore with a demo account", explanatory line, and three rows — Employee Alice Chen (`alice@example.test` / `EmployeePass123!`), Manager Bob Patel (`bob@example.test` / `ManagerPass123!`), Finance Carol Rivera (`carol@example.test` / `FinancePass123!`). Each row shows a role chip, name, email, the demo password in a monospace code chip, and a **Use** button. Clicking **Use** switches to the Sign in tab, fills the email and password fields, clears errors, and focuses the Sign in button. The form is not auto-submitted.

**Validation and error states:**

- Client-side checks mark the relevant field with a red outline and an inline message under the field, while the banner summarizes "Please correct the highlighted fields." The banner stays until the next submit or tab switch.
- Sign in messages: "Enter your email address.", "Enter a valid email address.", and "Enter your password."
- Create account messages: "Name must be between 2 and 80 characters.", "Enter your email address.", "Enter a valid email address.", "Choose a department.", and "Password must be at least 10 characters."
- A name over 80 characters cannot be entered due to `maxlength`, and the department select always has a value; server validation still applies.
- Server errors are shown in the banner using the server's message. Registration field errors from `details.fields` are mapped to the matching fields.
- Invalid credentials show "Invalid email or password." from `401 INVALID_CREDENTIALS`.
- Duplicate registration shows "An account with this email already exists." from `409 EMAIL_EXISTS`.
- Typing in a field clears its own inline error immediately.
- If a session expires during use, the app returns to this screen with the banner "Your session has expired. Please sign in again."

**Success:** On login or registration, the auth screen is hidden and the app shell appears, configured for the user's role, with Dashboard loaded, or the view named by the URL hash. A hash opened before signing in (`#/expenses`, `#/approvals`, or `#/finance`) is kept through sign-in and registration. If the signed-in role cannot access that view, Dashboard opens and the hash becomes `#/dashboard`.

---

### 4.2 Dashboard

**Purpose:** Give each role an at-a-glance summary of expense activity, department budgets, actionable queues, and recent expenses.

**Layout (top to bottom):**

1. **Intro row:** Personalized heading ("Welcome back, Alice"), a role-specific subtitle, and a primary **New expense** button with a plus icon. The icon is `aria-hidden`, so the accessible name is "New expense". Subtitles:
   - *Employee:* "Track your expenses from draft to reimbursement and keep an eye on department budgets."
   - *Manager:* "Stay on top of team requests and see where each department stands this month."
   - *Finance:* "Review escalated expenses, release reimbursements, and keep department budgets on track."
2. **KPI cards (4):**
   - **Drafts** — count of visible expenses in `draft`, sub-label "Saved and not yet submitted". Slate icon tile.
   - **In review** — count of `submitted` + `pending_finance`, sub-label "N with manager · M with Finance". Blue clock icon tile.
   - **Approved** — count of `approved`, sub-label "Waiting for reimbursement". Green check icon tile.
   - **Reimbursed** — sum of `reimbursed` amounts, sub-label counts reimbursements and notes scope ("of your expenses", "in Engineering", or "company-wide"). Indigo bank icon tile.
   - Scope follows visibility: employee sees own; manager sees own + department; Finance sees all. Counts and sums cover every visible expense, including those beyond the first page of API results.
3. **Dashboard grid (two columns on wide screens):**
   - **Department budgets panel (wider):** Header with title, subtitle showing the selected month ("Monthly caps for December 2026 · committed and pending spend"), and a month picker (`<input type="month">`, default current UTC month). A legend explains solid indigo = committed (approved & reimbursed) and striped amber = pending (submitted & finance). Each department row shows department name, `$X committed of $Y`, a progress bar (`role="progressbar"`, `aria-valuenow` = committed percentage, label "<Department> committed budget usage"), and a metadata line with Pending amount, Remaining amount (red if negative), and percentage of cap used. The bar is split into a solid committed segment and a striped pending segment limited to the remaining width. Changing the month reloads the dashboard budgets.
   - **Role-specific panel (narrower):**
     - *Employee — "Expense tips":* bullet list recapping draft ownership (only the owner edits, submits, or deletes a draft; the manager and Finance can view it), receipt threshold, dual approval, and category caps, plus **New expense** and **View my expenses** buttons.
     - *Manager — "Needs your approval":* subtitle with counts ("N submitted · M with Finance"). Up to three clickable queue rows showing title, owner, category, and amount; clicking opens the detail drawer. If none: green empty callout "You're all caught up". Footer button **Open Approval Queue**.
     - *Finance — "Finance actions":* up to three clickable pending-finance rows; if none, a green "No escalated expenses" callout; a summary row showing how many expenses are ready to reimburse with pending and ready totals; footer button **Open Finance Queue**.
4. **Recent expenses panel:** Latest five visible expenses in a compact data table (Expense title/merchant, Category chip, Owner when role is manager or Finance, Date, Amount, Status pill, chevron). A **View all** ghost button navigates to the Expenses list. Rows and title buttons open the detail drawer.

**States:**

- Loading: spinner + text in KPI grid, budget bars, queue panel, and recent expenses panel.
- Error: global alert banner at the top of the main content with the server/network message; KPI grid and queue cleared; budget area shows an empty state "Budgets could not be loaded".
- Empty recent expenses: empty state "No expenses yet" with a **New expense** action.
- Empty budgets (not expected with seeded departments): "No budgets configured".

---

### 4.3 Expenses List ("My Expenses" / "Team Expenses" / "All Expenses")

**Purpose:** Browse, search, filter, and paginate expenses visible to the current user, and start new expenses.

**Header:** View heading, role-specific description, and a primary **New expense** button with an `aria-hidden` plus icon on the right. Descriptions:

- *Employee:* "You see only your own expenses. Your manager and Finance can also view them, but only you can edit, submit, or delete your drafts."
- *Manager:* "Managers can review their own expenses plus every expense in their department. You cannot approve your own expenses."
- *Finance:* "Finance can review every expense across all departments, give final approval to escalated expenses, issue reimbursements, and export CSV reports."

**Filter bar (`role="search"`):**

- Search input with leading search icon, placeholder "Search title or merchant...", and a visually hidden label "Search title or merchant". Typing applies a debounced (260 ms) search and resets to page 1. Clearing the native search field also reapplies filters. Pressing Enter applies immediately.
- **Status** select: All statuses, Draft, Submitted, Pending finance, Approved, Rejected, Reimbursed.
- **Category** select: All categories, Meals, Software, Office, Travel, Other.
- **Department** select: hidden for employees and managers (their scope is already fixed); visible for Finance with All departments, Engineering, Design, Operations.
- **Clear filters** ghost button resets all filters, restores controls, and reloads page 1.

**Table columns:** Expense (title button + merchant secondary line), Category chip, Owner (avatar initials + name; manager/Finance only), Date (e.g. "Dec 20, 2026"), Amount (right-aligned, tabular), Status pill, and a chevron action button. Clicking the title, chevron, or anywhere else on a row (except interactive controls) opens the detail drawer.

**Pagination footer:** Left side "Showing 1–10 of 14 expenses" or "No expenses to show". Right side Previous button, "Page X of Y", Next button. Buttons are disabled at the respective boundary. The client requests `limit=10` per page. If the current page becomes empty while other expenses still match (for example after deleting the only draft on the last page), the list moves back to the last page that has rows.

**States:**

- Loading: spinner + "Loading expenses..." in the table area.
- Error (`role="alert"`): banner between the filter bar and the table area; the table and pagination are cleared.
- Empty with active filters: empty state "No expenses match your filters" with a **Clear filters** button.
- Empty without filters: employee sees "No expenses yet" with a **New expense** button; manager/Finance see "No expenses yet" with explanatory copy.
- Table empty cells are never rendered as blank rows; every non-empty list renders full rows.

---

### 4.4 New / Edit Expense Modal

**Purpose:** Create a draft expense or edit an existing draft in a focused form.

**Container:** Native modal `<dialog>` with header (title + subtitle + icon close button), form-level error alert (`role="alert"`) directly below the header, a two-column form grid (single column at 720 px and below), and a footer with Cancel (ghost) and primary submit (**Save draft** or **Save changes**).

**Fields (in order):**

| Field | Control | Layout | Hints / Rules |
| --- | --- | --- | --- |
| Title | Text input, `maxlength=120` | Full width (span 2) | Required, 3–120 characters. Placeholder "e.g. Client lunch with Harbor Studio". |
| Merchant | Text input, `maxlength=80` | Half width | Required, 2–80 characters. Placeholder "e.g. Green Bowl Kitchen". |
| Category | Select (`meals`, `software`, `office`, `travel`, `other`) | Half width | Default `meals` for new expenses. Below the select a dynamic hint: "<Category> expenses are capped at $X per expense." (Meals $75.00, Office $300.00, Software $500.00, Travel $2,500.00, Other $1,000.00). |
| Amount (USD) | Text input with `$` prefix, `inputmode="decimal"` | Half width | Accepts digits with an optional leading `$`, optional commas, and up to two decimal places. Must be between $0.01 and $10,000.00 and within the category cap. |
| Expense date | `<input type="date">` | Half width | Default today (UTC) for new expenses. `min` = 90 days ago, `max` = today. Hint: "Between Sep 22, 2026 and today (Dec 21, 2026)." |
| Receipt reference | Text input, `maxlength=80` | Full width | Optional for drafts. Label includes "optional for drafts". Hint: "Required to submit expenses of $50.00 or more." Placeholder "e.g. RCPT-2041". |
| Notes | Textarea, rows 3, `maxlength=500` | Full width | Optional. Live counter "0 / 500" aligned to the bottom right. Placeholder "Add context for your approver...". |

The browser enforces `maxlength` and the date control: extra characters cannot be entered, and an incomplete or impossible date counts as empty. Server validation still applies to every limit.

**Edit mode:** Opened from a draft's detail drawer. Header title becomes "Edit draft"; subtitle explains that changes can be saved here and submitted from the details panel; submit button reads "Save changes". Fields are prefilled with the draft's values and the amount is formatted to two decimals. The drawer closes before the modal opens.

**Client-side validation (on submit):**

- Title: "Title must be between 3 and 120 characters."
- Merchant: "Merchant must be between 2 and 80 characters."
- Category: "Choose a category." The select always has a value, so this message is only a safeguard.
- Amount parsing (`parseAmountToCents`): empty → "Enter an amount."; malformed → "Enter a valid dollar amount, such as 24.50."; more than two decimals → "Use at most two decimal places."; below $0.01 → "Amount must be at least $0.01."; above $10,000.00 → "Amount cannot exceed $10,000.00." Over the category cap → "<Category> expenses are capped at $X per expense."
- Date: required ("Choose the date the expense occurred."), valid `YYYY-MM-DD` ("Enter a valid date."), not in the future ("Expense date cannot be in the future."), not older than 90 days ("Expense date cannot be older than 90 days.").
- Receipt reference: "Receipt reference must be 80 characters or fewer." Notes: "Notes must be 500 characters or fewer." Longer text cannot be entered due to `maxlength`; server validation still applies.

On validation failure, the form-level alert shows "Please correct the highlighted fields.", all invalid fields are highlighted, inline errors appear under each, focus moves to the first invalid field, and no request is sent.

**Server error handling:** The form-level alert shows the server's message. Field-specific errors from `details.fields` map to their inputs; specific codes map to fields as well (`INVALID_AMOUNT` and `CATEGORY_CAP_EXCEEDED` → Amount; date-window codes → Expense date; `RECEIPT_REQUIRED` → Receipt reference). Editing a field clears that field's inline error; the form-level alert stays until the next submit.

**Submission:** Button shows "Creating..." or "Saving..." and is disabled. On success the modal closes, a success toast appears ("Draft created" / "Changes saved"), and the underlying view and navigation badges refresh. On failure the modal stays open with errors visible.

**Cancel/close:** Cancel button, the header close icon, and Escape close the dialog without saving.

---

### 4.5 Expense Detail Drawer

**Purpose:** Show the complete record of one expense, expose role- and state-appropriate actions, and host comments and the audit timeline.

**Container:** Native `<dialog>` styled as a right-side slide-over (540 px wide, full viewport height, 100% width on screens narrower than 540 px). Header is fixed at the top with an eyebrow "Expense · <Department>", the expense title as heading, and a close icon button. Content scrolls below.

**Content (top to bottom):**

1. **Error banner** (only when an action in the drawer fails): red alert banner at the top of the drawer content, below the fixed header, with the server message. The expense remains visible below it.
2. **Hero:** Large formatted amount, subtitle "<Merchant> · <Category>", and the current status pill on the right.
3. **Rejection callout** (if status is `rejected`): red box labeled "Rejected — reason" with the rejection reason text.
4. **Reimbursement callout** (if status is `reimbursed`): indigo box labeled "Reimbursement issued" with the reference (`REIMB-<id>`) and formatted timestamp.
5. **Metadata grid (2 columns):** Owner, Department, Expense date, Receipt reference (monospace, or muted "Not provided"), Created timestamp, Last updated timestamp. Timestamps with a time of day are shown in the browser's local time zone; the expense date is a calendar day and never shifts.
6. **Notes:** Read-only box preserving whitespace, or italic "No notes were added to this expense."
7. **Action panel** (only when applicable): tinted container with action buttons and explanatory hints. Exact rules:

| Status | Viewer | Actions shown | Hints |
| --- | --- | --- | --- |
| `draft` | Owner | **Submit for approval** (primary), **Edit draft** (secondary), **Delete draft** (ghost) | If amount ≥ $50.00 and no receipt reference: "A receipt reference is required before this expense can be submitted (amounts of $50.00 or more)." |
| `submitted` | Owner, any role | **Withdraw to draft** (secondary); approve and reject are never offered to the owner | "You can withdraw this expense while it is still waiting for manager approval." |
| `submitted` | Manager, same department, not owner | **Approve** (or **Approve & send to Finance** when > $1,000.00) (success), **Reject** (secondary) | For amounts over $1,000.00: "Because this expense is over $1,000.00, approval sends it to Finance for final approval." |
| `submitted` | Finance, not owner | No buttons | — |
| `pending_finance` | Finance, not owner | **Approve expense** (success), **Reject** (secondary) | "Final approval checks the department's monthly budget before committing this expense." |
| `pending_finance` | Finance owner | No buttons | "You cannot approve your own expense. Another Finance user must review it." |
| `pending_finance` | Owner (non-Finance) | No buttons | "Waiting for Finance to give final approval." |
| `rejected` | Owner | **Reopen as draft** (primary) | "Reopening clears the rejection reason and returns the expense to draft so you can edit and resubmit it." |
| `approved` | Finance, including the owner | **Mark as reimbursed** (primary) | "Issuing reimbursement records a reimbursement reference and timestamp." |
| `approved` | Owner (non-Finance) | No buttons | "Approved and waiting for Finance to issue reimbursement." |
| `reimbursed` | Anyone with read access | No buttons | — |

A viewer who is not listed for a status sees no action panel.

**Action behaviors:**

- Submit, withdraw, reopen, approve, and mark as reimbursed act immediately, without a confirmation dialog. Only deleting a draft asks for confirmation; rejecting asks for a reason.
- **Submit:** calls submit; on success re-renders the drawer with the new status, shows toast "Expense submitted", refreshes the current view and badges. If rejected (for example missing receipt), the error appears in the drawer banner and the drawer re-renders with the error.
- **Edit draft:** closes the drawer and opens the expense modal in edit mode.
- **Delete draft:** opens the confirmation modal ("Delete this draft?", confirm button "Delete draft"). On confirm, deletes the expense, closes the drawer, shows toast "Draft deleted", refreshes the view. On cancel, nothing changes.
- **Withdraw / Reopen:** transition, re-render the drawer, show a toast, refresh the view.
- **Approve:** sends approve. If the response status is `pending_finance`, toast is "Escalated to Finance" ("Approved and sent to Finance for final approval."); otherwise "Expense approved". If the server returns `409 BUDGET_EXCEEDED` or `403`, the error message is displayed in the drawer banner and the drawer data stays as-is.
- **Reject:** opens the Reject modal above the drawer. On success, the reject modal closes, the drawer refreshes to show `rejected` with reason, a toast appears, and the underlying view refreshes.
- **Mark as reimbursed:** calls reimburse; success toast includes the reimbursement reference; drawer re-renders showing the reimbursement callout and no further actions.

8. **Comments section:** Heading "Comments" with a count. List of comment cards, newest last (chronological order), each with an avatar showing initials, author name, relative timestamp (such as "5m ago"; from 30 days on, the UTC date) with full date/time in `title`, and body text. Empty list shows "No comments yet. Add context or ask a question below." Below is a comment form: a labelled textarea (label visually hidden, placeholder "Add a comment for the team...", `maxlength=500`), a live counter "0 / 500", an inline error paragraph (`role="alert"`), and a **Post comment** secondary button. The form has one field, so the inline error is its only alert and there is no form-level banner. Submitting an empty comment shows "Write a comment before posting.", sets `aria-invalid`, and focuses the textarea. Over 500 characters cannot be entered due to `maxlength`; server validation still applies. On success the drawer refreshes with the new comment, clears the input, and shows toast "Comment posted". Server errors appear inline next to the form.
9. **Audit trail section:** Heading "Audit trail" with event count. Vertical timeline, newest event first, with a circular initial marker, action label (Created, Updated, Submitted, Withdrawn, Escalated to Finance, Approved, Rejected, Reopened, Reimbursed, Commented), the same kind of relative timestamp with full date/time in `title`, and detail line "<detail> — <actor name>".

**States:** While loading, the drawer opens immediately with title "Loading..." and a centered spinner "Loading expense details...". If loading fails (for example forbidden or not found), the spinner is replaced: the title reads "Expense unavailable" and the error message is shown in the drawer banner area; closing returns to the previous view. Closing the drawer resets drawer state.

---

### 4.6 Approval Queue (Manager)

**Purpose:** Review submitted expenses from the manager's department and track escalated items already with Finance.

**Header:** Title "Approval Queue", description "Submitted expenses from your department. Expenses over $1,000.00 are escalated to Finance after your approval." Secondary **Refresh** button with refresh icon on the right.

**Summary stat cards (3):**

1. **Waiting for your decision** — count of submitted expenses in the department not owned by the manager; sub-label "$X in submitted expenses".
2. **Will escalate to Finance** — count of those with amount > $1,000.00; sub-label "$X above the $1,000.00 threshold".
3. **With Finance** — count of `pending_finance` expenses in the department; sub-label "$X awaiting final approval".

**Waiting for your decision panel:** Description line ("N expenses waiting for review" or "No submitted expenses are waiting for you"). Table columns: Expense, Category, Owner, Date, Amount, Status, Actions. Actions per row:

- Primary success button **Approve** (label becomes **Approve & escalate** for amounts over $1,000.00), with accessible label including the expense title.
- Secondary **Reject** button.

Clicking a row/title opens the detail drawer. Approve calls the API in place: the button shows "Approving..." and disables; on success a toast appears and both the queue tables, stats, and badges refresh. On failure (for example `409 BUDGET_EXCEEDED`), a persistent error banner appears between the summary stat cards and the tables, together with a "Could not approve expense" toast, and the row remains unchanged. Reject opens the Reject modal; valid rejection refreshes the queue.

Empty queue state: check icon, "You're all caught up", and "There are no submitted expenses in <Department> waiting for your approval right now."

**With Finance panel:** Description line "Approved by a department manager and awaiting final Finance approval". Read-only table of department expenses in `pending_finance`, whichever manager of the department approved them, using the standard columns and chevron action (opens drawer). Empty state: clock icon, "Nothing with Finance", and "Manager-approved <Department> expenses over $1,000.00 will appear here while Finance reviews them."

**States:** Loading placeholders in stats and both tables; error banner (`role="alert"`) between the stat cards and the tables, with stats/tables cleared on load failure.

---

### 4.7 Finance Queue (Finance)

**Purpose:** Give Finance final-approval control, reimbursement tracking, and CSV export.

**Header:** Title "Finance Queue", description "Final approval for escalated expenses, reimbursement tracking, and CSV exports." Right side: **Export month** month picker (default current UTC month; can be cleared to export all months) and secondary **Export CSV** button with download icon.

**Summary stat cards (3):**

1. **Pending final approval** — count of `pending_finance`; sub-label "$X escalated by managers".
2. **Ready to reimburse** — count of `approved`; sub-label "$X approved and waiting".
3. **Reimbursed** — total dollar amount of `reimbursed`; sub-label "N reimbursements issued".

**Pending Finance Approval panel:** Table columns Expense, Category, Owner, Department, Date, Amount, Status, Actions.

- Row actions for expenses not owned by the Finance user: **Approve** (success) and **Reject** (secondary).
- If a Finance user somehow owns a `pending_finance` expense, the action cell shows muted text "You cannot approve your own expense" instead of buttons.
- Approve runs in place with "Approving..." state, success toast, and refresh. Over-budget failures show the persistent error banner between the summary stat cards and the tables, and an error toast; the expense stays in `pending_finance` on reload/retry.
- Reject opens the Reject modal.
- Empty state: check icon, "No expenses waiting for final approval", and "Manager-approved expenses over $1,000.00 will show up here for Finance review."

**Ready to Reimburse panel:** Table columns Expense, Category, Owner, Department, Date, Amount, Status, Actions. Each row has a primary **Mark reimbursed** button. Clicking shows "Reimbursing...", disables the button, then on success shows toast "Reimbursement issued" with the reimbursement reference, refreshes stats/tables/badges, and removes the row from this table (it becomes `reimbursed`). On failure, error banner and error toast appear. Empty state: bank icon, "Nothing ready to reimburse", and "Approved expenses will appear here so you can issue reimbursement."

**CSV export behavior:**

- Clicking **Export CSV** requests `/api/expenses/export.csv` with `?month=<selected>` when a month is selected, or no query parameter when the picker is empty.
- Button shows "Preparing CSV..." and disables while fetching.
- On success, the browser downloads the response as a file named from the `Content-Disposition` header (for example `clearledger-expenses-2026-12.csv`), and a success toast summarizes the exported scope.
- On failure (for example role error, invalid month, or network error), the Finance error banner and an error toast show the message.
- A note below the panels reminds users: "CSV exports include approved and reimbursed expenses. Clear the export month to include every month."

**States:** Loading placeholders in stats and tables; error banner between the stat cards and the tables on load failure; refresh triggered after any approve, reject, reimbursement, or view navigation.

---

### 4.8 Reject Modal

**Purpose:** Capture a mandatory rejection reason before rejecting a submitted or escalated expense.

**Fields and layout (top to bottom):** Small modal with header "Reject expense", context line `Rejecting "<title>". Explain what needs to change before this can be approved.`, error alert banner, **Reason for rejection** textarea (rows 4, `maxlength=500`, placeholder "e.g. Missing itemized receipt for the amount claimed"), inline error paragraph, live character counter "0 / 500", then the hint "Share at least 10 characters so the employee knows what to fix.", and footer buttons **Cancel** and danger **Reject expense**.

**Validation:** Trimming; under 10 characters shows inline "Enter a reason of at least 10 characters." (when empty) or "Reason must be at least 10 characters (currently N)." with the banner "Please correct the highlighted fields.", and focuses the textarea without calling the API. Server `REJECTION_REASON_TOO_SHORT` is also mapped to the field and banner. Over 500 characters cannot be entered due to `maxlength`; server validation still applies.

**Submission:** Button shows "Rejecting..." and disables. On success the modal closes, toast "Expense rejected" appears with copy that the employee can reopen and resubmit, and both the drawer (if open on that expense) and current view refresh. On other errors the banner shows the server message. In both cases the button returns to **Reject expense** and re-enables, so the next rejection starts from a ready button.

---

### 4.9 Confirmation Modal

**Purpose:** Prevent accidental deletion of drafts.

- Opened by **Delete draft** in the detail drawer. No other action uses this dialog.
- Shows title "Delete this draft?", message `"<title>" will be permanently removed. This cannot be undone.`, Cancel ghost button, and danger confirm button "Delete draft".
- Resolves to true only on confirm; cancel, the close icon, and Escape resolve to false and leave the expense untouched.

---

### 4.10 Toasts and Banners

**Toasts:** Fixed bottom-right region (`aria-live="polite"`, `data-testid="toast-region"`), stacked, max width 360 px. Each toast is a white card with a colored left border (green success, red error, indigo neutral), bold title line, and normal-weight message text; auto-dismisses after about 4.6 seconds. While a dialog is open, the region sits inside the topmost open dialog, so toasts stay visible above it and are announced; when the last dialog closes, the region returns to the page. Toasts contain no controls and never block clicks on the content below them. Success toasts confirm completed actions; error toasts accompany persistent inline banners for failed queue actions and CSV export.

**Inline banners:** Red alert boxes (`role="alert"`) appear in a fixed place per container. They show the server's message text directly, or "Please correct the highlighted fields." when a client-side check fails.

| Container | Banner position |
| --- | --- |
| Auth card | Between the tabs and the form. |
| Dashboard | Top of the main content (the global error banner). |
| Expenses list | Between the filter bar and the table area. |
| Approval Queue, Finance Queue | Between the summary stat cards and the tables. |
| Expense modal, Reject modal | Directly below the modal header. |
| Expense detail drawer | Top of the drawer content, below the fixed header. |

**Loading indicators:** Inline CSS spinner (`.spinner`) with a short label replaces table/panel contents during fetches. Filter changes and pagination show a reloading state inside the table area without blocking the rest of the page.

---

## 5. Accessibility Checklist

- **Landmarks and headings:** `<main>`, `<aside aria-label="Primary navigation">`, `<nav>`, `<header>`, and ordered heading levels (`h1` in top bar, `h2` per view, `h3` per panel/dialog). The auth hero uses `h1`; forms use `h2`; modal titles use `h3`.
- **Labels:** Every input, select, and textarea has an associated `<label>`. Labels are visible, except for the expense search field and the comment textarea, whose labels are visually hidden (`sr-only`); icon-only buttons have descriptive `aria-label` attributes.
- **Dialogs:** Native `<dialog>` with `showModal()`, titled via `aria-labelledby`. Initial focus moves to the first relevant field or primary confirm action. Escape closes. Background content is inert while a modal is open.
- **Tables:** Data tables use `<caption class="sr-only">`, `<thead>`, `<th scope="col">`, and semantic `<button>` elements for title and action controls. Rows also support pointer clicks as a convenience.
- **Status and color:** Every status pill includes its text label; toasts have bold title lines and normal-weight message text; progress bars have `role="progressbar"`, min/max/now values, and an accessible label.
- **Navigation state:** Active nav items use `aria-current="page"`; mobile menu button toggles `aria-expanded`.
- **Forms:** Errors use `aria-invalid` on inputs, `role="alert"` on every inline error message and banner, and focus moves to the first invalid field in the expense, reject, and comment forms. Field hints are placed directly below their controls; in the Reject modal the hint follows the inline error and the character counter.
- **Motion:** `prefers-reduced-motion: reduce` disables view transitions, modal/drawer animations, spinner motion duration effectively, and smooth scrolling.
- **Contrast and targets:** Text/background combinations meet WCAG AA contrast (at least 4.5:1 for normal text), including placeholders, navigation badges, and the navigation section label. Buttons, small buttons, and icon buttons are at least 34 px wide and high, with 38–40 px form controls. The title buttons in table rows are exempt: they are styled as inline text links about 20 px high, and the whole row is a click target.
- **Keyboard:** All interactive controls are native buttons (including the sidebar navigation), inputs, selects, and textareas in tab order. Focus-visible uses a 2 px indigo outline with a 2 px offset; focused text fields show the same outline.

---

## 6. Automation Hooks (Stable Selectors)

ClearLedger uses semantic roles and labels as the primary automation surface. A small set of `data-testid` attributes is reserved for high-level regions so end-to-end checks can anchor to major surfaces without asserting on styling classes:

| `data-testid` | Region |
| --- | --- |
| `login-screen` | Authentication screen container. |
| `app-shell` | Authenticated application shell. |
| `dashboard-view` | Dashboard view section. |
| `expenses-view` | Expenses list view section. |
| `approval-queue-view` | Manager approval queue view section. |
| `finance-queue-view` | Finance queue view section. |
| `expense-modal` | New/Edit expense dialog. |
| `expense-drawer` | Expense detail drawer dialog. |
| `toast-region` | Live region containing transient toasts. |

Individual buttons, inputs, tables, and status pills do not carry artificial test IDs; they are located by role, accessible name, visible text, or standard form attributes.
