/* ==========================================================================
   ClearLedger client application
   Vanilla ES module — no external dependencies.
   ========================================================================== */

const CATEGORY_LABELS = {
  meals: "Meals",
  software: "Software",
  office: "Office",
  travel: "Travel",
  other: "Other",
};

const CATEGORY_CAPS = {
  meals: 7500,
  office: 30000,
  software: 50000,
  other: 100000,
  travel: 250000,
};

const STATUS_LABELS = {
  draft: "Draft",
  submitted: "Submitted",
  pending_finance: "Pending finance",
  approved: "Approved",
  rejected: "Rejected",
  reimbursed: "Reimbursed",
};

const ROLE_LABELS = {
  employee: "Employee",
  manager: "Manager",
  finance: "Finance",
};

const AUDIT_LABELS = {
  created: "Created",
  updated: "Updated",
  submitted: "Submitted",
  withdrawn: "Withdrawn",
  escalated: "Escalated to Finance",
  approved: "Approved",
  rejected: "Rejected",
  reopened: "Reopened",
  reimbursed: "Reimbursed",
  commented: "Commented",
};

const ROLE_TIPS = {
  employee:
    "You see only your own expenses. Your manager and Finance can also view them, but only you can edit, submit, or delete your drafts.",
  manager:
    "Managers can review their own expenses plus every expense in their department. You cannot approve your own expenses.",
  finance:
    "Finance can review every expense across all departments, give final approval to escalated expenses, issue reimbursements, and export CSV reports.",
};

const RECEIPT_THRESHOLD_CENTS = 5000;
const FINANCE_ESCALATION_THRESHOLD_CENTS = 100000;
const EXPENSE_PAGE_LIMIT = 10;
const API_MAX_PAGE_LIMIT = 100;
const CORRECT_FIELDS_MESSAGE = "Please correct the highlighted fields.";
const AUTH_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const state = {
  user: null,
  view: "dashboard",
  budgetMonth: currentUtcMonth(),
  filters: { search: "", status: "", category: "", department: "" },
  expensePage: 1,
  expenseTotal: 0,
  editingExpenseId: null,
  drawerExpenseId: null,
  drawerExpense: null,
  drawerError: "",
  rejectTargetId: null,
  rejectTargetTitle: "",
  searchDebounce: null,
};

const ICONS = {
  chevron:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
  inbox:
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13.5 6.3 5.8A1.5 1.5 0 0 1 7.7 4.7h8.6a1.5 1.5 0 0 1 1.4 1.1L20 13.5v4A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5v-4Z"/><path d="M4 13.5h4.5l1 2h5l1-2H20"/></svg>',
  file:
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3.5h7l4 4V19a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V5A1.5 1.5 0 0 1 7.5 3.5Z"/><path d="M14 3.5V8h4.5M9 12.5h6M9 16h4"/></svg>',
  clock:
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  check:
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="m8.3 12.2 2.5 2.5 4.9-5.4"/></svg>',
  bank:
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6.5 12h.01M17.5 12h.01"/></svg>',
  plus:
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
};

/* --------------------------------------------------------------------------
   Small utilities
   -------------------------------------------------------------------------- */

function $(id) {
  return document.getElementById(id);
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMoney(cents) {
  const negative = cents < 0;
  const absolute = Math.abs(Math.round(cents));
  const whole = Math.floor(absolute / 100);
  const fraction = String(absolute % 100).padStart(2, "0");
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}$${grouped}.${fraction}`;
}

function formatDate(dateKey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey || "")) return dateKey || "—";
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatDateTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso || "—";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function timeAgo(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso || "";
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return formatDate(iso.slice(0, 10));
}

function initials(name) {
  return String(name || "?")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || "")
    .join("");
}

function todayUtcKey() {
  return new Date().toISOString().slice(0, 10);
}

function currentUtcMonth() {
  return new Date().toISOString().slice(0, 7);
}

function addDaysUtc(dateKey, days) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return shifted.toISOString().slice(0, 10);
}

function monthLabel(monthKey) {
  if (!/^\d{4}-\d{2}$/.test(monthKey || "")) return monthKey || "";
  const [year, month] = monthKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function debounce(fn, delay) {
  return (...args) => {
    window.clearTimeout(state.searchDebounce);
    state.searchDebounce = window.setTimeout(() => fn(...args), delay);
  };
}

function parseAmountToCents(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^\$/, "")
    .replace(/,/g, "");
  if (!cleaned) return { error: "Enter an amount." };
  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    return { error: "Enter a valid dollar amount, such as 24.50." };
  }
  const [whole, fraction = ""] = cleaned.split(".");
  if (fraction.length > 2) return { error: "Use at most two decimal places." };
  const cents = Number(whole) * 100 + Number(`${fraction}00`.slice(0, 2));
  if (!Number.isSafeInteger(cents) || cents < 1) {
    return { error: "Amount must be at least $0.01." };
  }
  if (cents > 1000000) {
    return { error: "Amount cannot exceed $10,000.00." };
  }
  return { cents };
}

function setButtonLoading(button, loading, loadingText = "Working...") {
  if (!button) return;
  if (loading) {
    if (!button.dataset.originalHtml) button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.textContent = loadingText;
  } else {
    button.disabled = false;
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }
}

/* --------------------------------------------------------------------------
   API client
   -------------------------------------------------------------------------- */

async function apiFetch(path, options = {}) {
  const headers = {};
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(path, {
      method: options.method || "GET",
      headers,
      credentials: "same-origin",
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    const error = new Error("Unable to reach the server. Check your connection and try again.");
    error.code = "NETWORK_ERROR";
    error.status = 0;
    throw error;
  }

  if (options.raw) {
    // Raw callers (CSV export) read the body themselves, but an expired
    // session must still send the user back to the sign-in screen.
    if (response.status === 401 && !options.noAuthRedirect) handleSessionExpired();
    return response;
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const error = new Error(
      data && typeof data.message === "string"
        ? data.message
        : `Request failed with status ${response.status}.`,
    );
    error.status = response.status;
    error.code = (data && data.error) || "REQUEST_FAILED";
    error.details = data && data.details;
    if (response.status === 401 && !options.noAuthRedirect) {
      handleSessionExpired();
    }
    throw error;
  }
  return data;
}

/**
 * Every expense that matches the query. The API returns at most 100 rows per
 * page, so counts, sums, and queues must read all pages to be correct.
 */
async function fetchAllExpenses(query = {}) {
  const fetchPage = (page) =>
    apiFetch(`/api/expenses?${new URLSearchParams({ ...query, page: String(page), limit: String(API_MAX_PAGE_LIMIT) })}`);
  const first = await fetchPage(1);
  const pageCount = Math.ceil(first.total / first.limit);
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, pageCount - 1) }, (_, index) => fetchPage(index + 2)),
  );
  // An expense created between two requests can push a row onto the next page.
  const byId = new Map();
  for (const data of [first, ...rest]) {
    for (const expense of data.items) byId.set(expense.id, expense);
  }
  return [...byId.values()];
}

/* --------------------------------------------------------------------------
   Toasts, alerts, dialogs
   -------------------------------------------------------------------------- */

const dialogStack = [];

/**
 * An open modal dialog is drawn above the rest of the page and makes it inert.
 * The toast region therefore lives inside the topmost open dialog, and returns
 * to the page when the last one closes.
 */
function mountToastRegion() {
  while (dialogStack.length > 0 && !dialogStack[dialogStack.length - 1].open) dialogStack.pop();
  const host = dialogStack[dialogStack.length - 1] || document.body;
  const region = $("toast-region");
  if (region.parentElement !== host) host.appendChild(region);
}

function toast(message, variant = "success", title = "") {
  mountToastRegion();
  const region = $("toast-region");
  const node = document.createElement("div");
  node.className = `toast toast-${variant}`;
  node.setAttribute("role", variant === "error" ? "alert" : "status");
  const heading = title || (variant === "error" ? "Something went wrong" : "Done");
  node.innerHTML = `<div><strong>${esc(heading)}</strong><span>${esc(message)}</span></div>`;
  region.appendChild(node);
  window.setTimeout(() => {
    node.remove();
  }, 4600);
}

function showBanner(id, message) {
  const banner = $(id);
  if (!banner) return;
  banner.textContent = message;
  banner.hidden = !message;
}

function loadingHtml(label) {
  return `<div class="loading-state"><span class="spinner" aria-hidden="true"></span><span>${esc(label)}</span></div>`;
}

function emptyStateHtml({ title, text, actionHtml = "", icon = ICONS.inbox }) {
  return `<div class="empty-state">
    <span class="empty-icon">${icon}</span>
    <h4>${esc(title)}</h4>
    <p>${esc(text)}</p>
    ${actionHtml}
  </div>`;
}

function openDialog(dialog) {
  if (dialog.open) return;
  dialog.showModal();
  dialogStack.push(dialog);
  mountToastRegion();
}

function closeDialog(dialog) {
  if (dialog && dialog.open) dialog.close();
  mountToastRegion();
}

function markFieldInvalid(input, errorElement, message) {
  if (input) {
    const field = input.closest(".field");
    if (field) field.classList.add("invalid");
    input.setAttribute("aria-invalid", "true");
    if (errorElement) errorElement.textContent = message;
  }
}

function clearFieldErrors(form) {
  if (!form) return;
  form.querySelectorAll(".field.invalid").forEach((field) => field.classList.remove("invalid"));
  form.querySelectorAll(".field-error").forEach((node) => {
    node.textContent = "";
  });
  form.querySelectorAll("[aria-invalid]").forEach((node) => node.removeAttribute("aria-invalid"));
}

/* --------------------------------------------------------------------------
   Auth screen
   -------------------------------------------------------------------------- */

let authTab = "login";

function switchAuthTab(tab) {
  authTab = tab === "register" ? "register" : "login";
  document.querySelectorAll("[data-auth-tab]").forEach((button) => {
    const active = button.dataset.authTab === authTab;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active));
  });
  $("login-form").hidden = authTab !== "login";
  $("register-form").hidden = authTab !== "register";
  showBanner("auth-error", "");
  clearFieldErrors($("login-form"));
  clearFieldErrors($("register-form"));
}

function showAuthScreen(message = "", { keepHash = false } = {}) {
  closeAllDialogs();
  state.user = null;
  state.drawerExpenseId = null;
  state.drawerExpense = null;
  navBadgesRequestSeq += 1;
  resetNavBadges();
  $("app-shell").hidden = true;
  $("auth-screen").hidden = false;
  switchAuthTab("login");
  showBanner("auth-error", message);
  if (window.location.hash && !keepHash) {
    window.history.replaceState(null, "", window.location.pathname);
  }
  document.title = "Sign in · ClearLedger";
}

function handleSessionExpired() {
  if (!state.user) return;
  showAuthScreen("Your session has expired. Please sign in again.");
}

function showAuthError(message, fields = {}, prefix = "") {
  showBanner("auth-error", message);
  const map = prefix === "login" ? ["email", "password"] : ["name", "email", "department", "password"];
  for (const field of map) {
    const input = $(`${prefix}-${field}`);
    const errorNode = $(`${prefix}-${field}-error`);
    if (fields && fields[field]) {
      markFieldInvalid(input, errorNode, fields[field]);
    } else if (errorNode) {
      errorNode.textContent = "";
      const wrapper = input?.closest(".field");
      if (wrapper) wrapper.classList.remove("invalid");
      input?.removeAttribute("aria-invalid");
    }
  }
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  const form = $("login-form");
  clearFieldErrors(form);
  showBanner("auth-error", "");
  const email = $("login-email").value.trim();
  const password = $("login-password").value;
  const fields = {};
  if (!email) fields.email = "Enter your email address.";
  else if (!AUTH_EMAIL_PATTERN.test(email)) fields.email = "Enter a valid email address.";
  if (!password) fields.password = "Enter your password.";
  if (Object.keys(fields).length > 0) {
    showAuthError(CORRECT_FIELDS_MESSAGE, fields, "login");
    return;
  }
  const submit = $("login-submit");
  setButtonLoading(submit, true, "Signing in...");
  try {
    const data = await apiFetch("/api/auth/login", {
      method: "POST",
      body: { email, password },
      noAuthRedirect: true,
    });
    form.reset();
    enterApp(data.user);
  } catch (error) {
    showAuthError(error.message, {}, "login");
  } finally {
    setButtonLoading(submit, false);
  }
}

async function handleRegisterSubmit(event) {
  event.preventDefault();
  const form = $("register-form");
  clearFieldErrors(form);
  showBanner("auth-error", "");
  const name = $("register-name").value.trim();
  const email = $("register-email").value.trim();
  const department = $("register-department").value;
  const password = $("register-password").value;
  const fields = {};
  if (name.length < 2 || name.length > 80) fields.name = "Name must be between 2 and 80 characters.";
  if (!email) fields.email = "Enter your email address.";
  else if (!AUTH_EMAIL_PATTERN.test(email)) fields.email = "Enter a valid email address.";
  if (!["Engineering", "Design", "Operations"].includes(department)) {
    fields.department = "Choose a department.";
  }
  if (password.length < 10) fields.password = "Password must be at least 10 characters.";
  if (Object.keys(fields).length > 0) {
    showAuthError(CORRECT_FIELDS_MESSAGE, fields, "register");
    return;
  }
  const submit = $("register-submit");
  setButtonLoading(submit, true, "Creating account...");
  try {
    const data = await apiFetch("/api/auth/register", {
      method: "POST",
      body: { name, email, department, password },
      noAuthRedirect: true,
    });
    form.reset();
    enterApp(data.user);
  } catch (error) {
    const serverFields =
      error.details && error.details.fields ? error.details.fields : {};
    showAuthError(error.message, serverFields, "register");
  } finally {
    setButtonLoading(submit, false);
  }
}

function fillDemoAccount(button) {
  switchAuthTab("login");
  $("login-email").value = button.dataset.demoEmail || "";
  $("login-password").value = button.dataset.demoPassword || "";
  showBanner("auth-error", "");
  $("login-submit").focus();
}

async function handleSignOut() {
  try {
    await apiFetch("/api/auth/logout", { method: "POST", noAuthRedirect: true });
  } catch {
    // Clearing the local session below is still safe if the server is unreachable.
  }
  showAuthScreen("");
}

/* --------------------------------------------------------------------------
   Navigation & role setup
   -------------------------------------------------------------------------- */

function allowedViews() {
  if (!state.user) return [];
  if (state.user.role === "manager") return ["dashboard", "expenses", "approvals"];
  if (state.user.role === "finance") return ["dashboard", "expenses", "finance"];
  return ["dashboard", "expenses"];
}

function viewMeta(view) {
  const role = state.user.role;
  if (view === "dashboard") {
    return {
      title: "Dashboard",
      subtitle:
        role === "finance"
          ? "Company-wide spending, budgets, and finance actions"
          : role === "manager"
            ? "Your team's expenses, approvals, and budgets"
            : "Your expenses, approvals, and department budgets",
    };
  }
  if (view === "expenses") {
    if (role === "finance") {
      return { title: "All Expenses", subtitle: "Every expense across all departments" };
    }
    if (role === "manager") {
      return { title: "Team Expenses", subtitle: `Your expenses and ${state.user.department} submissions` };
    }
    return { title: "My Expenses", subtitle: "Your drafts, submissions, and reimbursements" };
  }
  if (view === "approvals") {
    return { title: "Approval Queue", subtitle: `${state.user.department} expenses waiting for a decision` };
  }
  return { title: "Finance Queue", subtitle: "Final approvals, reimbursements, and CSV exports" };
}

function configureChrome() {
  const user = state.user;
  const roleLabel = ROLE_LABELS[user.role] || user.role;
  const navExpensesLabel = $("nav-expenses-label");
  navExpensesLabel.textContent =
    user.role === "finance" ? "All Expenses" : user.role === "manager" ? "Team Expenses" : "My Expenses";

  $("nav-approvals").hidden = user.role !== "manager";
  $("nav-finance").hidden = user.role !== "finance";
  resetNavBadges();

  $("sidebar-avatar").textContent = initials(user.name);
  $("sidebar-user-name").textContent = user.name;
  $("sidebar-user-meta").textContent = `${roleLabel} · ${user.department}`;
  $("topbar-role").textContent = roleLabel;
  $("topbar-role").className = `role-chip role-${user.role}`;
  $("topbar-user").textContent = `${user.name} · ${user.department}`;

  $("filter-department-wrap").hidden = user.role !== "finance";
  $("expenses-heading").textContent =
    user.role === "finance" ? "All Expenses" : user.role === "manager" ? "Team Expenses" : "My Expenses";
  $("expenses-subtitle").textContent = ROLE_TIPS[user.role];

  $("dashboard-greeting").textContent = `Welcome back, ${user.name.split(" ")[0]}`;
  $("dashboard-subtitle").textContent =
    user.role === "finance"
      ? "Review escalated expenses, release reimbursements, and keep department budgets on track."
      : user.role === "manager"
        ? "Stay on top of team requests and see where each department stands this month."
        : "Track your expenses from draft to reimbursement and keep an eye on department budgets.";

  $("recent-sub").textContent =
    user.role === "finance"
      ? "The latest expenses across all departments"
      : user.role === "manager"
        ? `The latest expenses in ${user.department}`
        : "Your latest expenses";
}

function enterApp(user) {
  state.user = user;
  state.filters = { search: "", status: "", category: "", department: "" };
  state.expensePage = 1;
  state.expenseTotal = 0;
  state.budgetMonth = currentUtcMonth();
  state.drawerExpenseId = null;
  state.drawerExpense = null;
  state.drawerError = "";

  configureChrome();
  $("auth-screen").hidden = true;
  $("app-shell").hidden = false;
  $("global-error").hidden = true;
  $("budget-month").value = state.budgetMonth;
  $("export-month").value = currentUtcMonth();
  resetFilterInputs();

  document.querySelectorAll(".nav-item").forEach((item) => {
    item.setAttribute("aria-current", item.dataset.view === state.view ? "page" : "false");
  });

  const hashView = (window.location.hash || "").replace(/^#\/?/, "");
  navigate(hashView);
}

function setViewHash(view) {
  const desired = `#/${view}`;
  if (window.location.hash !== desired) {
    window.history.replaceState(null, "", desired);
  }
}

function navigate(view) {
  if (!state.user) return;
  const target = allowedViews().includes(view) ? view : "dashboard";
  state.view = target;

  document.querySelectorAll(".nav-item").forEach((item) => {
    item.setAttribute("aria-current", item.dataset.view === target ? "page" : "false");
  });

  const sections = {
    dashboard: "view-dashboard",
    expenses: "view-expenses",
    approvals: "view-approvals",
    finance: "view-finance",
  };
  for (const [name, id] of Object.entries(sections)) {
    $(id).hidden = name !== target;
  }

  const meta = viewMeta(target);
  $("topbar-title").textContent = meta.title;
  $("topbar-subtitle").textContent = meta.subtitle;
  document.title = `${meta.title} · ClearLedger`;

  setViewHash(target);

  closeMobileSidebar();
  $("global-error").hidden = true;

  if (target === "dashboard") loadDashboard();
  else if (target === "expenses") loadExpenses();
  else if (target === "approvals") loadApprovals();
  else if (target === "finance") loadFinance();

  refreshNavBadges();
}

function openMobileSidebar() {
  $("app-shell").classList.add("sidebar-open");
  $("sidebar-backdrop").hidden = false;
  $("menu-toggle").setAttribute("aria-expanded", "true");
}

function closeMobileSidebar() {
  $("app-shell").classList.remove("sidebar-open");
  $("sidebar-backdrop").hidden = true;
  $("menu-toggle").setAttribute("aria-expanded", "false");
}

let navBadgesRequestSeq = 0;

function resetNavBadges() {
  for (const id of ["nav-approvals-badge", "nav-finance-badge"]) {
    const badge = $(id);
    if (!badge) continue;
    badge.textContent = "0";
    badge.hidden = true;
  }
}

async function refreshNavBadges() {
  if (!state.user) return;
  const seq = ++navBadgesRequestSeq;
  const expectedUserId = state.user.id;
  const expectedRole = state.user.role;
  try {
    if (expectedRole === "manager") {
      const submitted = await fetchAllExpenses({ status: "submitted" });
      if (seq !== navBadgesRequestSeq || !state.user || state.user.id !== expectedUserId) return;
      const count = submitted.filter((expense) => expense.ownerId !== expectedUserId).length;
      const badge = $("nav-approvals-badge");
      badge.textContent = String(count);
      badge.hidden = count === 0;
    } else if (expectedRole === "finance") {
      const [pending, approved] = await Promise.all([
        apiFetch("/api/expenses?status=pending_finance&limit=1"),
        apiFetch("/api/expenses?status=approved&limit=1"),
      ]);
      if (seq !== navBadgesRequestSeq || !state.user || state.user.id !== expectedUserId) return;
      const count = pending.total + approved.total;
      const badge = $("nav-finance-badge");
      badge.textContent = String(count);
      badge.hidden = count === 0;
    }
  } catch {
    // Badge counts are a convenience; ignore background failures.
  }
}

async function refreshCurrentView() {
  if (!state.user) return;
  await Promise.all([refreshBadgesSafe(), reloadCurrentView()]);
}

async function refreshBadgesSafe() {
  await refreshNavBadges();
}

async function reloadCurrentView() {
  if (state.view === "dashboard") await loadDashboard();
  else if (state.view === "expenses") await loadExpenses();
  else if (state.view === "approvals") await loadApprovals();
  else if (state.view === "finance") await loadFinance();
}

/* --------------------------------------------------------------------------
   Table renderer
   -------------------------------------------------------------------------- */

function statusPill(status) {
  const label = STATUS_LABELS[status] || status;
  return `<span class="status-pill status-${esc(status)}">${esc(label)}</span>`;
}

function emptyActionForRole() {
  return `<button type="button" class="btn btn-primary btn-sm" data-action="new-expense">${ICONS.plus} New expense</button>`;
}

function expenseTableHtml(items, options = {}) {
  const {
    showOwner = false,
    showDepartment = false,
    caption = "Expenses",
    actionsFor = null,
  } = options;

  const headers = ["Expense", "Category"];
  if (showOwner) headers.push("Owner");
  if (showDepartment) headers.push("Department");
  headers.push("Date", "Amount", "Status");
  const hasActionsColumn = typeof actionsFor === "function";

  const headHtml = headers
    .map((label) => {
      if (label === "Amount") return '<th scope="col" class="num">Amount</th>';
      return `<th scope="col">${esc(label)}</th>`;
    })
    .join("");

  const rowsHtml = items
    .map((expense) => {
      const actionHtml = hasActionsColumn ? actionsFor(expense) : "";
      const actionCell = hasActionsColumn
        ? `<td class="actions-cell"><div class="row-actions">${actionHtml}</div></td>`
        : `<td class="actions-cell"><button type="button" class="icon-btn row-chevron" data-open-expense="${esc(expense.id)}" aria-label="View details for ${esc(expense.title)}">${ICONS.chevron}</button></td>`;
      return `<tr class="expense-row" data-expense-id="${esc(expense.id)}">
        <td>
          <button type="button" class="row-title" data-open-expense="${esc(expense.id)}">${esc(expense.title)}</button>
          <div class="row-sub">${esc(expense.merchant)}</div>
        </td>
        <td><span class="category-chip">${esc(CATEGORY_LABELS[expense.category] || expense.category)}</span></td>
        ${showOwner ? `<td><div class="owner-cell"><span class="avatar avatar-sm" aria-hidden="true">${esc(initials(expense.ownerName))}</span><span>${esc(expense.ownerName)}</span></div></td>` : ""}
        ${showDepartment ? `<td>${esc(expense.department)}</td>` : ""}
        <td>${esc(formatDate(expense.expenseDate))}</td>
        <td class="num">${esc(formatMoney(expense.amountCents))}</td>
        <td>${statusPill(expense.status)}</td>
        ${actionCell}
      </tr>`;
    })
    .join("");

  return `<div class="table-scroll">
    <table class="data-table">
      <caption class="sr-only">${esc(caption)}</caption>
      <thead>
        <tr>
          ${headHtml}
          <th scope="col"><span class="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>`;
}

/* --------------------------------------------------------------------------
   Dashboard
   -------------------------------------------------------------------------- */

let dashboardRequestSeq = 0;

async function loadDashboard() {
  const seq = ++dashboardRequestSeq;
  $("kpi-grid").innerHTML = loadingHtml("Loading summary...");
  $("budget-bars").innerHTML = loadingHtml("Loading budgets...");
  $("dashboard-queue").innerHTML = loadingHtml("Loading queue...");
  $("recent-expenses").innerHTML = loadingHtml("Loading recent expenses...");
  showBanner("global-error", "");

  const month = state.budgetMonth || currentUtcMonth();
  try {
    const [items, budgetsData] = await Promise.all([
      fetchAllExpenses(),
      apiFetch(`/api/budgets?month=${encodeURIComponent(month)}`),
    ]);
    if (seq !== dashboardRequestSeq) return;
    renderKpis(items);
    renderBudgets(budgetsData);
    renderDashboardQueue(items);
    renderRecentExpenses(items);
  } catch (error) {
    if (seq !== dashboardRequestSeq) return;
    if (error.code === "UNAUTHENTICATED") return;
    showBanner("global-error", error.message);
    $("kpi-grid").innerHTML = "";
    $("budget-bars").innerHTML = emptyStateHtml({
      title: "Budgets could not be loaded",
      text: error.message,
    });
    $("dashboard-queue").innerHTML = "";
    $("recent-expenses").innerHTML = "";
  }
}

function renderKpis(items) {
  const drafts = items.filter((expense) => expense.status === "draft");
  const submitted = items.filter((expense) => expense.status === "submitted");
  const pendingFinance = items.filter((expense) => expense.status === "pending_finance");
  const approved = items.filter((expense) => expense.status === "approved");
  const reimbursed = items.filter((expense) => expense.status === "reimbursed");
  const reimbursedTotal = reimbursed.reduce((sum, expense) => sum + expense.amountCents, 0);
  const scopeWord =
    state.user.role === "finance" ? "company-wide" : state.user.role === "manager" ? `in ${state.user.department}` : "of your expenses";

  const cards = [
    {
      label: "Drafts",
      value: String(drafts.length),
      sub: "Saved and not yet submitted",
      icon: ICONS.file,
      tone: "tone-slate",
    },
    {
      label: "In review",
      value: String(submitted.length + pendingFinance.length),
      sub: `${submitted.length} with manager · ${pendingFinance.length} with Finance`,
      icon: ICONS.clock,
      tone: "tone-blue",
    },
    {
      label: "Approved",
      value: String(approved.length),
      sub: "Waiting for reimbursement",
      icon: ICONS.check,
      tone: "tone-green",
    },
    {
      label: "Reimbursed",
      value: formatMoney(reimbursedTotal),
      sub: `${reimbursed.length} reimbursement${reimbursed.length === 1 ? "" : "s"} ${scopeWord}`,
      icon: ICONS.bank,
      tone: "tone-indigo",
    },
  ];

  $("kpi-grid").innerHTML = cards
    .map(
      (card) => `<article class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">${esc(card.label)}</span>
          <span class="kpi-icon ${card.tone}">${card.icon}</span>
        </div>
        <div class="kpi-value">${esc(card.value)}</div>
        <div class="kpi-sub">${esc(card.sub)}</div>
      </article>`,
    )
    .join("");
}

function renderBudgets(data) {
  $("budgets-sub").textContent = `Monthly caps for ${monthLabel(data.month)} · committed and pending spend`;
  const budgets = data.budgets || [];
  if (budgets.length === 0) {
    $("budget-bars").innerHTML = emptyStateHtml({
      title: "No budgets configured",
      text: "Department budgets will appear here once they are set up.",
    });
    return;
  }
  $("budget-bars").innerHTML = budgets
    .map((budget) => {
      const cap = budget.capCents || 1;
      const committedPct = Math.max(0, Math.min(100, (budget.committedCents / cap) * 100));
      const pendingPct = Math.max(
        0,
        Math.min(100 - committedPct, (budget.pendingCents / cap) * 100),
      );
      const over = budget.remainingCents < 0;
      return `<div class="budget-row">
        <div class="budget-row-head">
          <span class="budget-dept">${esc(budget.department)}</span>
          <span class="budget-figures"><strong>${esc(formatMoney(budget.committedCents))}</strong> committed of ${esc(formatMoney(budget.capCents))}</span>
        </div>
        <div class="budget-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(committedPct)}" aria-label="${esc(budget.department)} committed budget usage">
          <span class="budget-fill" style="width:${committedPct.toFixed(2)}%"></span>
          ${pendingPct > 0 ? `<span class="budget-pending" style="width:${pendingPct.toFixed(2)}%"></span>` : ""}
        </div>
        <div class="budget-meta">
          <span>Pending <strong>${esc(formatMoney(budget.pendingCents))}</strong></span>
          <span>Remaining <strong class="${over ? "over-budget" : ""}">${esc(formatMoney(budget.remainingCents))}</strong></span>
          <span>${committedPct.toFixed(1)}% of cap used</span>
        </div>
      </div>`;
    })
    .join("");
}

function renderDashboardQueue(items) {
  const panel = $("dashboard-queue");
  const user = state.user;

  if (user.role === "employee") {
    panel.innerHTML = `<div class="panel-header">
        <div>
          <h3>Expense tips</h3>
          <p class="panel-sub">A quick reminder of how approvals work</p>
        </div>
      </div>
      <div class="queue-tip">
        <ul>
          <li>Only you can edit, submit, or delete your drafts; your manager and Finance can view them.</li>
          <li>Receipts are required for expenses of $50.00 or more.</li>
          <li>Expenses over $1,000.00 are reviewed by both your manager and Finance.</li>
          <li>Meals are capped at $75.00, office at $300.00, software at $500.00, other at $1,000.00, and travel at $2,500.00.</li>
        </ul>
      </div>
      <div class="queue-panel-footer">
        <button type="button" class="btn btn-primary btn-sm" data-action="new-expense">${ICONS.plus} New expense</button>
        <button type="button" class="btn btn-secondary btn-sm" data-goto="expenses">View my expenses</button>
      </div>`;
    return;
  }

  if (user.role === "manager") {
    const waiting = items.filter(
      (expense) => expense.status === "submitted" && expense.ownerId !== user.id,
    );
    const withFinance = items.filter((expense) => expense.status === "pending_finance");
    const rows = waiting
      .slice(0, 3)
      .map(
        (expense) => `<button type="button" class="queue-item" data-open-expense="${esc(expense.id)}">
          <span class="queue-item-info">
            <strong>${esc(expense.title)}</strong>
            <span>${esc(expense.ownerName)} · ${esc(CATEGORY_LABELS[expense.category] || expense.category)}</span>
          </span>
          <span class="queue-item-amount">${esc(formatMoney(expense.amountCents))}</span>
        </button>`,
      )
      .join("");

    panel.innerHTML = `<div class="panel-header">
        <div>
          <h3>Needs your approval</h3>
          <p class="panel-sub">${waiting.length} submitted · ${withFinance.length} with Finance</p>
        </div>
      </div>
      ${
        waiting.length > 0
          ? `<div class="queue-list">${rows}</div>`
          : `<div class="queue-empty"><strong>You're all caught up</strong><span>No submitted expenses in ${esc(user.department)} are waiting for your approval.</span></div>`
      }
      <div class="queue-panel-footer">
        <button type="button" class="btn btn-primary btn-sm" data-goto="approvals">Open Approval Queue</button>
      </div>`;
    return;
  }

  // Finance
  const pending = items.filter((expense) => expense.status === "pending_finance");
  const approved = items.filter((expense) => expense.status === "approved");
  const pendingTotal = pending.reduce((sum, expense) => sum + expense.amountCents, 0);
  const approvedTotal = approved.reduce((sum, expense) => sum + expense.amountCents, 0);
  const rows = pending
    .slice(0, 3)
    .map(
      (expense) => `<button type="button" class="queue-item" data-open-expense="${esc(expense.id)}">
        <span class="queue-item-info">
          <strong>${esc(expense.title)}</strong>
          <span>${esc(expense.ownerName)} · ${esc(expense.department)}</span>
        </span>
        <span class="queue-item-amount">${esc(formatMoney(expense.amountCents))}</span>
      </button>`,
    )
    .join("");

  panel.innerHTML = `<div class="panel-header">
      <div>
        <h3>Finance actions</h3>
        <p class="panel-sub">Escalated expenses and reimbursements</p>
      </div>
    </div>
    ${
      pending.length > 0
        ? `<div class="queue-list">${rows}</div>`
        : `<div class="queue-empty"><strong>No escalated expenses</strong><span>Nothing is waiting for final Finance approval right now.</span></div>`
    }
    <div class="queue-list" style="margin-top: 10px;">
      <button type="button" class="queue-item" data-goto="finance">
        <span class="queue-item-info">
          <strong>${approved.length} ready to reimburse</strong>
          <span>Pending Finance total: ${esc(formatMoney(pendingTotal))} · Ready to reimburse: ${esc(formatMoney(approvedTotal))}</span>
        </span>
        ${ICONS.chevron}
      </button>
    </div>
    <div class="queue-panel-footer">
      <button type="button" class="btn btn-primary btn-sm" data-goto="finance">Open Finance Queue</button>
    </div>`;
}

function renderRecentExpenses(items) {
  const recent = items.slice(0, 5);
  if (recent.length === 0) {
    $("recent-expenses").innerHTML = emptyStateHtml({
      title: "No expenses yet",
      text: "Create your first expense to see it appear in this list.",
      actionHtml: state.user ? emptyActionForRole() : "",
    });
    return;
  }
  $("recent-expenses").innerHTML = expenseTableHtml(recent, {
    showOwner: state.user.role !== "employee",
    caption: "Recent expenses",
  });
}

/* --------------------------------------------------------------------------
   Expenses list view
   -------------------------------------------------------------------------- */

let expensesRequestSeq = 0;

function resetFilterInputs() {
  $("filter-search").value = state.filters.search;
  $("filter-status").value = state.filters.status;
  $("filter-category").value = state.filters.category;
  $("filter-department").value = state.filters.department;
}

function hasActiveFilters() {
  return Boolean(
    state.filters.search ||
      state.filters.status ||
      state.filters.category ||
      state.filters.department,
  );
}

async function loadExpenses() {
  const seq = ++expensesRequestSeq;
  const wrap = $("expenses-table-wrap");
  wrap.innerHTML = loadingHtml("Loading expenses...");
  $("expenses-pagination").innerHTML = "";
  showBanner("expenses-error", "");

  const params = new URLSearchParams();
  params.set("page", String(state.expensePage));
  params.set("limit", String(EXPENSE_PAGE_LIMIT));
  if (state.filters.search.trim()) params.set("search", state.filters.search.trim());
  if (state.filters.status) params.set("status", state.filters.status);
  if (state.filters.category) params.set("category", state.filters.category);
  if (state.filters.department) params.set("department", state.filters.department);

  try {
    const data = await apiFetch(`/api/expenses?${params.toString()}`);
    if (seq !== expensesRequestSeq) return;
    state.expenseTotal = data.total;
    state.expensePage = data.page;

    // The current page can become empty after a change (for example deleting
    // the only draft on the last page); move back to the last page that has
    // rows instead of showing an empty state while expenses still exist.
    if (data.items.length === 0 && data.total > 0 && data.page > 1) {
      state.expensePage = Math.max(1, Math.ceil(data.total / data.limit));
      await loadExpenses();
      return;
    }

    if (data.items.length === 0) {
      const filtered = hasActiveFilters();
      wrap.innerHTML = filtered
        ? emptyStateHtml({
            title: "No expenses match your filters",
            text: "Try a different search term or clear the filters to see more expenses.",
            actionHtml:
              '<button type="button" class="btn btn-secondary btn-sm" id="empty-clear-filters">Clear filters</button>',
          })
        : emptyStateHtml({
            title: "No expenses yet",
            text:
              state.user.role === "employee"
                ? "Create your first expense as a draft, then submit it when you're ready."
                : "Expenses will appear here as soon as employees start creating them.",
            actionHtml: state.user.role === "employee" ? emptyActionForRole() : "",
          });
    } else {
      wrap.innerHTML = expenseTableHtml(data.items, {
        showOwner: state.user.role !== "employee",
        caption: "Expenses",
      });
    }
    renderExpensesPagination(data);
  } catch (error) {
    if (seq !== expensesRequestSeq) return;
    if (error.code === "UNAUTHENTICATED") return;
    wrap.innerHTML = "";
    showBanner("expenses-error", error.message);
  }
}

function renderExpensesPagination(data) {
  const footer = $("expenses-pagination");
  if (data.total === 0) {
    footer.innerHTML = '<span>No expenses to show</span>';
    return;
  }
  const totalPages = Math.max(1, Math.ceil(data.total / data.limit));
  const start = (data.page - 1) * data.limit + 1;
  const end = Math.min(data.total, data.page * data.limit);
  footer.innerHTML = `<span>Showing ${start}–${end} of ${data.total} expense${data.total === 1 ? "" : "s"}</span>
    <div class="pagination-controls">
      <button type="button" class="btn btn-secondary btn-sm" id="expenses-prev" ${data.page <= 1 ? "disabled" : ""}>Previous</button>
      <span class="page-indicator">Page ${data.page} of ${totalPages}</span>
      <button type="button" class="btn btn-secondary btn-sm" id="expenses-next" ${data.page >= totalPages ? "disabled" : ""}>Next</button>
    </div>`;
  $("expenses-prev")?.addEventListener("click", () => {
    if (state.expensePage > 1) {
      state.expensePage -= 1;
      loadExpenses();
    }
  });
  $("expenses-next")?.addEventListener("click", () => {
    if (state.expensePage < totalPages) {
      state.expensePage += 1;
      loadExpenses();
    }
  });
}

function applyFilters() {
  state.filters.search = $("filter-search").value;
  state.filters.status = $("filter-status").value;
  state.filters.category = $("filter-category").value;
  state.filters.department = $("filter-department").value;
  state.expensePage = 1;
  loadExpenses();
}

function clearFilters() {
  state.filters = { search: "", status: "", category: "", department: "" };
  state.expensePage = 1;
  resetFilterInputs();
  loadExpenses();
}

/* --------------------------------------------------------------------------
   Approval Queue (manager)
   -------------------------------------------------------------------------- */

let approvalsRequestSeq = 0;

async function loadApprovals() {
  if (!state.user || state.user.role !== "manager") return;
  const seq = ++approvalsRequestSeq;
  showBanner("approvals-error", "");
  $("approvals-table-wrap").innerHTML = loadingHtml("Loading approval queue...");
  $("approvals-finance-wrap").innerHTML = loadingHtml("Loading escalated expenses...");
  $("approvals-stats").innerHTML = loadingHtml("Loading summary...");

  try {
    const [submitted, withFinance] = await Promise.all([
      fetchAllExpenses({ status: "submitted" }),
      fetchAllExpenses({ status: "pending_finance" }),
    ]);
    if (seq !== approvalsRequestSeq) return;

    const waiting = submitted.filter((expense) => expense.ownerId !== state.user.id);
    const highValue = waiting.filter(
      (expense) => expense.amountCents > FINANCE_ESCALATION_THRESHOLD_CENTS,
    );
    const waitingTotal = waiting.reduce((sum, expense) => sum + expense.amountCents, 0);
    const highValueTotal = highValue.reduce((sum, expense) => sum + expense.amountCents, 0);
    const financeTotal = withFinance.reduce((sum, expense) => sum + expense.amountCents, 0);

    $("approvals-stats").innerHTML = [
      {
        label: "Waiting for your decision",
        value: String(waiting.length),
        sub: `${formatMoney(waitingTotal)} in submitted expenses`,
      },
      {
        label: "Will escalate to Finance",
        value: String(highValue.length),
        sub: `${formatMoney(highValueTotal)} above the $1,000.00 threshold`,
      },
      {
        label: "With Finance",
        value: String(withFinance.length),
        sub: `${formatMoney(financeTotal)} awaiting final approval`,
      },
    ]
      .map(
        (stat) => `<div class="mini-stat">
          <span class="mini-stat-label">${esc(stat.label)}</span>
          <span class="mini-stat-value">${esc(stat.value)}</span>
          <span class="mini-stat-sub">${esc(stat.sub)}</span>
        </div>`,
      )
      .join("");

    $("approvals-count-label").textContent =
      waiting.length === 0
        ? "No submitted expenses are waiting for you"
        : `${waiting.length} expense${waiting.length === 1 ? "" : "s"} waiting for review`;

    if (waiting.length === 0) {
      $("approvals-table-wrap").innerHTML = `<div class="table-empty">${emptyStateHtml({
        title: "You're all caught up",
        text: `There are no submitted expenses in ${state.user.department} waiting for your approval right now.`,
        icon: ICONS.check,
      })}</div>`;
    } else {
      $("approvals-table-wrap").innerHTML = expenseTableHtml(waiting, {
        showOwner: true,
        caption: "Submitted expenses waiting for manager approval",
        actionsFor: (expense) => {
          const approveLabel =
            expense.amountCents > FINANCE_ESCALATION_THRESHOLD_CENTS
              ? "Approve & escalate"
              : "Approve";
          return `<button type="button" class="btn btn-success btn-sm" data-approve-expense="${esc(expense.id)}" aria-label="${esc(approveLabel)}: ${esc(expense.title)}">${esc(approveLabel)}</button>
            <button type="button" class="btn btn-secondary btn-sm" data-reject-expense="${esc(expense.id)}" aria-label="Reject: ${esc(expense.title)}">Reject</button>`;
        },
      });
    }

    if (withFinance.length === 0) {
      $("approvals-finance-wrap").innerHTML = emptyStateHtml({
        title: "Nothing with Finance",
        text: `Manager-approved ${state.user.department} expenses over $1,000.00 will appear here while Finance reviews them.`,
        icon: ICONS.clock,
      });
    } else {
      $("approvals-finance-wrap").innerHTML = expenseTableHtml(withFinance, {
        showOwner: true,
        caption: "Expenses awaiting final Finance approval",
      });
    }
  } catch (error) {
    if (seq !== approvalsRequestSeq) return;
    if (error.code === "UNAUTHENTICATED") return;
    showBanner("approvals-error", error.message);
    $("approvals-stats").innerHTML = "";
    $("approvals-table-wrap").innerHTML = "";
    $("approvals-finance-wrap").innerHTML = "";
  }
}

/* --------------------------------------------------------------------------
   Finance Queue
   -------------------------------------------------------------------------- */

let financeRequestSeq = 0;

async function loadFinance() {
  if (!state.user || state.user.role !== "finance") return;
  const seq = ++financeRequestSeq;
  showBanner("finance-error", "");
  $("finance-pending-wrap").innerHTML = loadingHtml("Loading pending approvals...");
  $("finance-approved-wrap").innerHTML = loadingHtml("Loading ready reimbursements...");
  $("finance-stats").innerHTML = loadingHtml("Loading summary...");

  try {
    const [pending, approved, reimbursed] = await Promise.all([
      fetchAllExpenses({ status: "pending_finance" }),
      fetchAllExpenses({ status: "approved" }),
      fetchAllExpenses({ status: "reimbursed" }),
    ]);
    if (seq !== financeRequestSeq) return;

    const sum = (list) => list.reduce((total, expense) => total + expense.amountCents, 0);

    $("finance-stats").innerHTML = [
      {
        label: "Pending final approval",
        value: String(pending.length),
        sub: `${formatMoney(sum(pending))} escalated by managers`,
      },
      {
        label: "Ready to reimburse",
        value: String(approved.length),
        sub: `${formatMoney(sum(approved))} approved and waiting`,
      },
      {
        label: "Reimbursed",
        value: formatMoney(sum(reimbursed)),
        sub: `${reimbursed.length} reimbursement${reimbursed.length === 1 ? "" : "s"} issued`,
      },
    ]
      .map(
        (stat) => `<div class="mini-stat">
          <span class="mini-stat-label">${esc(stat.label)}</span>
          <span class="mini-stat-value">${esc(stat.value)}</span>
          <span class="mini-stat-sub">${esc(stat.sub)}</span>
        </div>`,
      )
      .join("");

    if (pending.length === 0) {
      $("finance-pending-wrap").innerHTML = emptyStateHtml({
        title: "No expenses waiting for final approval",
        text: "Manager-approved expenses over $1,000.00 will show up here for Finance review.",
        icon: ICONS.check,
      });
    } else {
      $("finance-pending-wrap").innerHTML = expenseTableHtml(pending, {
        showOwner: true,
        showDepartment: true,
        caption: "Expenses awaiting final Finance approval",
        actionsFor: (expense) =>
          expense.ownerId === state.user.id
            ? `<span class="muted small">You cannot approve your own expense</span>`
            : `<button type="button" class="btn btn-success btn-sm" data-approve-expense="${esc(expense.id)}" aria-label="Approve expense: ${esc(expense.title)}">Approve</button>
               <button type="button" class="btn btn-secondary btn-sm" data-reject-expense="${esc(expense.id)}" aria-label="Reject expense: ${esc(expense.title)}">Reject</button>`,
      });
    }

    if (approved.length === 0) {
      $("finance-approved-wrap").innerHTML = emptyStateHtml({
        title: "Nothing ready to reimburse",
        text: "Approved expenses will appear here so you can issue reimbursement.",
        icon: ICONS.bank,
      });
    } else {
      $("finance-approved-wrap").innerHTML = expenseTableHtml(approved, {
        showOwner: true,
        showDepartment: true,
        caption: "Approved expenses ready for reimbursement",
        actionsFor: (expense) =>
          `<button type="button" class="btn btn-primary btn-sm" data-reimburse-expense="${esc(expense.id)}" aria-label="Mark as reimbursed: ${esc(expense.title)}">Mark reimbursed</button>`,
      });
    }
  } catch (error) {
    if (seq !== financeRequestSeq) return;
    if (error.code === "UNAUTHENTICATED") return;
    showBanner("finance-error", error.message);
    $("finance-stats").innerHTML = "";
    $("finance-pending-wrap").innerHTML = "";
    $("finance-approved-wrap").innerHTML = "";
  }
}

async function exportCsv() {
  const button = $("export-csv-btn");
  const month = $("export-month").value;
  showBanner("finance-error", "");
  setButtonLoading(button, true, "Preparing CSV...");
  try {
    const query = month ? `?month=${encodeURIComponent(month)}` : "";
    const response = await apiFetch(`/api/expenses/export.csv${query}`, { raw: true });
    if (!response.ok) {
      let message = `Export failed with status ${response.status}.`;
      let code = "EXPORT_FAILED";
      try {
        const data = await response.json();
        if (data && data.message) message = data.message;
        if (data && data.error) code = data.error;
      } catch {
        // Keep the generic message when the body is not JSON.
      }
      const error = new Error(message);
      error.code = code;
      throw error;
    }
    const blob = await response.blob();
    const disposition = response.headers.get("content-disposition") || "";
    const filenameMatch = /filename="([^"]+)"/.exec(disposition);
    const filename = filenameMatch ? filenameMatch[1] : "clearledger-expenses.csv";
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(
      month ? `Approved and reimbursed expenses for ${monthLabel(month)} were exported.` : "All approved and reimbursed expenses were exported.",
      "success",
      "CSV export ready",
    );
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") return;
    showBanner("finance-error", error.message);
    toast(error.message, "error", "Export failed");
  } finally {
    setButtonLoading(button, false);
  }
}

/* --------------------------------------------------------------------------
   Expense modal (new / edit draft)
   -------------------------------------------------------------------------- */

function updateCategoryCapHint() {
  const category = $("expense-category").value;
  const cap = CATEGORY_CAPS[category];
  const label = CATEGORY_LABELS[category];
  $("category-cap-hint").textContent = `${label} expenses are capped at ${formatMoney(cap)} per expense.`;
}

function updateNotesCount() {
  const length = $("expense-notes").value.length;
  $("notes-count").textContent = `${length} / 500`;
}

function updateDateWindowHint() {
  const today = todayUtcKey();
  const minDate = addDaysUtc(today, -90);
  $("expense-date").min = minDate;
  $("expense-date").max = today;
  $("date-window-hint").textContent = `Between ${formatDate(minDate)} and today (${formatDate(today)}).`;
}

function clearExpenseFormErrors() {
  const form = $("expense-form");
  clearFieldErrors(form);
  showBanner("expense-form-error", "");
}

function setExpenseFieldError(fieldKey, message) {
  const errorMap = {
    title: ["expense-title", "err-expense-title"],
    merchant: ["expense-merchant", "err-expense-merchant"],
    category: ["expense-category", "err-expense-category"],
    amount: ["expense-amount", "err-expense-amount"],
    amountCents: ["expense-amount", "err-expense-amount"],
    date: ["expense-date", "err-expense-date"],
    expenseDate: ["expense-date", "err-expense-date"],
    receipt: ["expense-receipt", "err-expense-receipt"],
    receiptRef: ["expense-receipt", "err-expense-receipt"],
    notes: ["expense-notes", "err-expense-notes"],
  };
  const entry = errorMap[fieldKey];
  if (!entry) return;
  markFieldInvalid($(entry[0]), $(entry[1]), message);
}

function openExpenseModal(expense = null) {
  clearExpenseFormErrors();
  const form = $("expense-form");
  form.reset();
  state.editingExpenseId = expense ? expense.id : null;

  $("expense-modal-title").textContent = expense ? "Edit draft" : "New expense";
  $("expense-modal-sub").textContent = expense
    ? "Update this draft, then save your changes. You can submit it from the expense details panel."
    : "Save as a draft now and submit it for approval when it is ready.";
  $("expense-save-btn").textContent = expense ? "Save changes" : "Save draft";

  const today = todayUtcKey();
  if (expense) {
    $("expense-id").value = expense.id;
    $("expense-title").value = expense.title;
    $("expense-merchant").value = expense.merchant;
    $("expense-category").value = expense.category;
    $("expense-amount").value = (expense.amountCents / 100).toFixed(2);
    $("expense-date").value = expense.expenseDate;
    $("expense-receipt").value = expense.receiptRef || "";
    $("expense-notes").value = expense.notes || "";
  } else {
    $("expense-id").value = "";
    $("expense-category").value = "meals";
    $("expense-date").value = today;
  }

  updateCategoryCapHint();
  updateDateWindowHint();
  updateNotesCount();

  openDialog($("expense-modal"));
  window.setTimeout(() => $("expense-title").focus(), 30);
}

function clearFieldErrorOnInput(event) {
  const input = event.target;
  if (!(input instanceof HTMLElement)) return;
  const field = input.closest(".field");
  if (!field || !field.classList.contains("invalid")) return;
  field.classList.remove("invalid");
  input.removeAttribute("aria-invalid");
  const errorNode = field.querySelector(".field-error");
  if (errorNode) errorNode.textContent = "";
}

function validateExpenseForm() {
  const errors = {};
  const title = $("expense-title").value.trim();
  const merchant = $("expense-merchant").value.trim();
  const category = $("expense-category").value;
  const amountRaw = $("expense-amount").value;
  const expenseDate = $("expense-date").value;
  const receiptRef = $("expense-receipt").value.trim();
  const notes = $("expense-notes").value;

  if (title.length < 3 || title.length > 120) {
    errors.title = "Title must be between 3 and 120 characters.";
  }
  if (merchant.length < 2 || merchant.length > 80) {
    errors.merchant = "Merchant must be between 2 and 80 characters.";
  }
  if (!Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, category)) {
    errors.category = "Choose a category.";
  }

  const parsedAmount = parseAmountToCents(amountRaw);
  let amountCents = null;
  if (parsedAmount.error) {
    errors.amount = parsedAmount.error;
  } else {
    amountCents = parsedAmount.cents;
    const cap = CATEGORY_CAPS[category];
    if (cap !== undefined && amountCents > cap) {
      errors.amount = `${CATEGORY_LABELS[category]} expenses are capped at ${formatMoney(cap)} per expense.`;
    }
  }

  const today = todayUtcKey();
  const minDate = addDaysUtc(today, -90);
  if (!expenseDate) {
    errors.date = "Choose the date the expense occurred.";
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(expenseDate)) {
    errors.date = "Enter a valid date.";
  } else if (expenseDate > today) {
    errors.date = "Expense date cannot be in the future.";
  } else if (expenseDate < minDate) {
    errors.date = "Expense date cannot be older than 90 days.";
  }

  if (receiptRef.length > 80) {
    errors.receipt = "Receipt reference must be 80 characters or fewer.";
  }
  if (notes.length > 500) {
    errors.notes = "Notes must be 500 characters or fewer.";
  }

  return {
    errors,
    payload: {
      title,
      merchant,
      category,
      amountCents,
      currency: "USD",
      expenseDate,
      receiptRef: receiptRef || null,
      notes,
    },
  };
}

async function handleExpenseSubmit(event) {
  event.preventDefault();
  clearExpenseFormErrors();
  const { errors, payload } = validateExpenseForm();
  const errorKeys = Object.keys(errors);
  if (errorKeys.length > 0) {
    showBanner("expense-form-error", CORRECT_FIELDS_MESSAGE);
    for (const key of errorKeys) setExpenseFieldError(key, errors[key]);
    const first = errorKeys[0];
    const firstInput =
      first === "amount" ? $("expense-amount") : first === "date" ? $("expense-date") : $(`expense-${first}`);
    firstInput?.focus();
    return;
  }

  const submit = $("expense-save-btn");
  setButtonLoading(submit, true, state.editingExpenseId ? "Saving..." : "Creating...");
  try {
    if (state.editingExpenseId) {
      await apiFetch(`/api/expenses/${encodeURIComponent(state.editingExpenseId)}`, {
        method: "PATCH",
        body: payload,
      });
      closeDialog($("expense-modal"));
      toast("Your draft has been updated.", "success", "Changes saved");
    } else {
      await apiFetch("/api/expenses", { method: "POST", body: payload });
      closeDialog($("expense-modal"));
      toast("Your expense was saved as a draft.", "success", "Draft created");
    }
    state.editingExpenseId = null;
    await refreshCurrentView();
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") return;
    showBanner("expense-form-error", error.message);
    if (error.details && error.details.fields) {
      for (const [field, message] of Object.entries(error.details.fields)) {
        setExpenseFieldError(field, String(message));
      }
    } else if (error.code === "INVALID_AMOUNT" || error.code === "CATEGORY_CAP_EXCEEDED") {
      setExpenseFieldError("amount", error.message);
    } else if (
      error.code === "FUTURE_DATE_NOT_ALLOWED" ||
      error.code === "EXPENSE_TOO_OLD" ||
      error.code === "INVALID_DATE"
    ) {
      setExpenseFieldError("date", error.message);
    } else if (error.code === "RECEIPT_REQUIRED") {
      setExpenseFieldError("receipt", error.message);
    } else if (error.code === "INVALID_CURRENCY") {
      showBanner("expense-form-error", error.message);
    }
  } finally {
    setButtonLoading(submit, false);
  }
}

/* --------------------------------------------------------------------------
   Expense detail drawer
   -------------------------------------------------------------------------- */

function drawerActionsFor(expense) {
  const user = state.user;
  const isOwner = expense.ownerId === user.id;
  const buttons = [];
  const hints = [];

  if (expense.status === "draft") {
    if (isOwner) {
      const needsReceipt =
        expense.amountCents >= RECEIPT_THRESHOLD_CENTS && !(expense.receiptRef && expense.receiptRef.trim());
      buttons.push(
        `<button type="button" class="btn btn-primary btn-sm" data-drawer-action="submit">Submit for approval</button>`,
        `<button type="button" class="btn btn-secondary btn-sm" data-drawer-action="edit">Edit draft</button>`,
        `<button type="button" class="btn btn-ghost btn-sm" data-drawer-action="delete">Delete draft</button>`,
      );
      if (needsReceipt) {
        hints.push("A receipt reference is required before this expense can be submitted (amounts of $50.00 or more).");
      }
    }
  } else if (expense.status === "submitted") {
    if (isOwner) {
      buttons.push(
        `<button type="button" class="btn btn-secondary btn-sm" data-drawer-action="withdraw">Withdraw to draft</button>`,
      );
      hints.push("You can withdraw this expense while it is still waiting for manager approval.");
    } else if (user.role === "manager" && user.department === expense.department) {
      const approveLabel =
        expense.amountCents > FINANCE_ESCALATION_THRESHOLD_CENTS
          ? "Approve & send to Finance"
          : "Approve";
      buttons.push(
        `<button type="button" class="btn btn-success btn-sm" data-drawer-action="approve">${esc(approveLabel)}</button>`,
        `<button type="button" class="btn btn-secondary btn-sm" data-drawer-action="reject">Reject</button>`,
      );
      if (expense.amountCents > FINANCE_ESCALATION_THRESHOLD_CENTS) {
        hints.push("Because this expense is over $1,000.00, approval sends it to Finance for final approval.");
      }
    }
  } else if (expense.status === "pending_finance") {
    if (user.role === "finance") {
      if (isOwner) {
        hints.push("You cannot approve your own expense. Another Finance user must review it.");
      } else {
        buttons.push(
          `<button type="button" class="btn btn-success btn-sm" data-drawer-action="approve">Approve expense</button>`,
          `<button type="button" class="btn btn-secondary btn-sm" data-drawer-action="reject">Reject</button>`,
        );
        hints.push("Final approval checks the department's monthly budget before committing this expense.");
      }
    } else if (isOwner) {
      hints.push("Waiting for Finance to give final approval.");
    }
  } else if (expense.status === "rejected") {
    if (isOwner) {
      buttons.push(
        `<button type="button" class="btn btn-primary btn-sm" data-drawer-action="reopen">Reopen as draft</button>`,
      );
      hints.push("Reopening clears the rejection reason and returns the expense to draft so you can edit and resubmit it.");
    }
  } else if (expense.status === "approved") {
    if (user.role === "finance") {
      buttons.push(
        `<button type="button" class="btn btn-primary btn-sm" data-drawer-action="reimburse">Mark as reimbursed</button>`,
      );
      hints.push("Issuing reimbursement records a reimbursement reference and timestamp.");
    } else if (isOwner) {
      hints.push("Approved and waiting for Finance to issue reimbursement.");
    }
  }

  if (buttons.length === 0 && hints.length === 0) return "";
  return `<div class="drawer-actions">
    ${buttons.join("")}
    ${hints.map((hint) => `<p class="drawer-hint">${esc(hint)}</p>`).join("")}
  </div>`;
}

function renderDrawerContent() {
  const expense = state.drawerExpense;
  if (!expense) {
    // The first load failed (for example 403 or 404): replace the loading
    // spinner with the error so the drawer never stays stuck on "Loading...".
    if (state.drawerError) {
      $("drawer-eyebrow").textContent = "Expense";
      $("drawer-title").textContent = "Expense unavailable";
      $("drawer-content").innerHTML = `<div class="alert alert-error" role="alert" id="drawer-alert">${esc(state.drawerError)}</div>`;
    }
    return;
  }
  $("drawer-eyebrow").textContent = `Expense · ${expense.department}`;
  $("drawer-title").textContent = expense.title;

  const receiptMissing = !expense.receiptRef;
  const comments = expense.comments || [];
  const auditLog = expense.auditLog || [];

  const commentsHtml =
    comments.length === 0
      ? '<p class="comments-empty">No comments yet. Add context or ask a question below.</p>'
      : `<div class="comments-list">${comments
          .map(
            (comment) => `<div class="comment-item">
              <span class="avatar avatar-sm" aria-hidden="true">${esc(initials(comment.authorName))}</span>
              <div class="comment-content">
                <div class="comment-head">
                  <strong>${esc(comment.authorName)}</strong>
                  <time datetime="${esc(comment.createdAt)}" title="${esc(formatDateTime(comment.createdAt))}">${esc(timeAgo(comment.createdAt))}</time>
                </div>
                <p class="comment-body">${esc(comment.body)}</p>
              </div>
            </div>`,
          )
          .join("")}</div>`;

  const timelineHtml = `<ol class="timeline">${auditLog
    .slice()
    .reverse()
    .map((entry) => {
      const label = AUDIT_LABELS[entry.action] || entry.action;
      return `<li class="timeline-item">
        <span class="timeline-dot" aria-hidden="true">${esc((label[0] || "•").toUpperCase())}</span>
        <div class="timeline-content">
          <div class="timeline-title">
            <strong>${esc(label)}</strong>
            <time datetime="${esc(entry.at)}" title="${esc(formatDateTime(entry.at))}">${esc(timeAgo(entry.at))}</time>
          </div>
          <p class="timeline-detail">${esc(entry.detail)} — ${esc(entry.actorName)}</p>
        </div>
      </li>`;
    })
    .join("")}</ol>`;

  $("drawer-content").innerHTML = `
    ${state.drawerError ? `<div class="alert alert-error" role="alert" id="drawer-alert">${esc(state.drawerError)}</div>` : ""}
    <div class="drawer-hero">
      <div>
        <div class="drawer-amount">${esc(formatMoney(expense.amountCents))}</div>
        <p class="drawer-subline">${esc(expense.merchant)} · ${esc(CATEGORY_LABELS[expense.category] || expense.category)}</p>
      </div>
      ${statusPill(expense.status)}
    </div>

    ${
      expense.status === "rejected" && expense.rejectionReason
        ? `<div class="rejection-box"><strong>Rejected — reason</strong>${esc(expense.rejectionReason)}</div>`
        : ""
    }
    ${
      expense.status === "reimbursed" && expense.reimbursementRef
        ? `<div class="reimburse-box"><strong>Reimbursement issued</strong>Reference ${esc(expense.reimbursementRef)}${expense.reimbursedAt ? ` · ${esc(formatDateTime(expense.reimbursedAt))}` : ""}</div>`
        : ""
    }

    <dl class="drawer-meta-grid">
      <div class="meta-item"><dt>Owner</dt><dd>${esc(expense.ownerName)}</dd></div>
      <div class="meta-item"><dt>Department</dt><dd>${esc(expense.department)}</dd></div>
      <div class="meta-item"><dt>Expense date</dt><dd>${esc(formatDate(expense.expenseDate))}</dd></div>
      <div class="meta-item"><dt>Receipt reference</dt><dd>${receiptMissing ? '<span class="muted">Not provided</span>' : `<span class="mono">${esc(expense.receiptRef)}</span>`}</dd></div>
      <div class="meta-item"><dt>Created</dt><dd>${esc(formatDateTime(expense.createdAt))}</dd></div>
      <div class="meta-item"><dt>Last updated</dt><dd>${esc(formatDateTime(expense.updatedAt))}</dd></div>
    </dl>

    <div class="drawer-section">
      <h4>Notes</h4>
      ${
        expense.notes
          ? `<div class="notes-box">${esc(expense.notes)}</div>`
          : '<div class="notes-box empty">No notes were added to this expense.</div>'
      }
    </div>

    ${drawerActionsFor(expense)}

    <div class="drawer-section">
      <h4>Comments <span>${comments.length}</span></h4>
      ${commentsHtml}
      <form class="comment-form" id="comment-form" novalidate>
        <label for="comment-body" class="sr-only">Add a comment</label>
        <textarea id="comment-body" name="body" rows="2" maxlength="500" placeholder="Add a comment for the team..."></textarea>
        <div class="form-row">
          <p class="field-error" id="comment-error" role="alert"></p>
          <span class="char-count" id="comment-char-count">0 / 500</span>
          <button type="submit" class="btn btn-secondary btn-sm" id="comment-submit">Post comment</button>
        </div>
      </form>
    </div>

    <div class="drawer-section">
      <h4>Audit trail <span>${auditLog.length} events</span></h4>
      ${timelineHtml}
    </div>`;

  bindDrawerEvents();
}

function bindDrawerEvents() {
  const container = $("drawer-content");
  const expense = state.drawerExpense;
  if (!expense) return;

  container.querySelectorAll("[data-drawer-action]").forEach((button) => {
    button.addEventListener("click", () => runDrawerAction(button.dataset.drawerAction));
  });

  const commentInput = container.querySelector("#comment-body");
  const commentForm = container.querySelector("#comment-form");
  commentInput?.addEventListener("input", () => {
    const count = container.querySelector("#comment-char-count");
    if (count) count.textContent = `${commentInput.value.length} / 500`;
    const error = container.querySelector("#comment-error");
    if (error) error.textContent = "";
    commentInput.removeAttribute("aria-invalid");
  });
  commentForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = commentInput.value.trim();
    const errorNode = container.querySelector("#comment-error");
    if (!body) {
      if (errorNode) errorNode.textContent = "Write a comment before posting.";
      commentInput.setAttribute("aria-invalid", "true");
      commentInput.focus();
      return;
    }
    const submit = container.querySelector("#comment-submit");
    setButtonLoading(submit, true, "Posting...");
    try {
      await apiFetch(`/api/expenses/${encodeURIComponent(expense.id)}/comments`, {
        method: "POST",
        body: { body },
      });
      state.drawerError = "";
      await refreshDrawer();
      toast("Comment added.", "success", "Comment posted");
    } catch (error) {
      if (error.code === "UNAUTHENTICATED") return;
      if (errorNode) errorNode.textContent = error.message;
      setButtonLoading(submit, false);
    }
  });
}

async function refreshDrawer() {
  const id = state.drawerExpenseId;
  if (!id) return;
  try {
    const expense = await apiFetch(`/api/expenses/${encodeURIComponent(id)}`);
    if (state.drawerExpenseId !== id) return;
    state.drawerExpense = expense;
    renderDrawerContent();
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") return;
    if (state.drawerExpenseId !== id) return;
    state.drawerError = error.message;
    renderDrawerContent();
  }
}

async function openExpenseDrawer(id) {
  state.drawerExpenseId = id;
  state.drawerExpense = null;
  state.drawerError = "";
  $("drawer-eyebrow").textContent = "Expense";
  $("drawer-title").textContent = "Loading...";
  $("drawer-content").innerHTML = loadingHtml("Loading expense details...");
  openDialog($("expense-drawer"));
  await refreshDrawer();
}

async function runDrawerAction(action) {
  const expense = state.drawerExpense;
  if (!expense) return;
  const drawer = $("expense-drawer");
  state.drawerError = "";

  if (action === "edit") {
    closeDialog(drawer);
    openExpenseModal(expense);
    return;
  }

  if (action === "reject") {
    openRejectModal(expense.id, expense.title);
    return;
  }

  if (action === "delete") {
    const confirmed = await confirmAction({
      title: "Delete this draft?",
      message: `"${expense.title}" will be permanently removed. This cannot be undone.`,
      confirmLabel: "Delete draft",
    });
    if (!confirmed) return;
    const button = drawer.querySelector('[data-drawer-action="delete"]');
    setButtonLoading(button, true, "Deleting...");
    try {
      await apiFetch(`/api/expenses/${encodeURIComponent(expense.id)}`, { method: "DELETE" });
      closeDialog(drawer);
      toast("The draft expense was deleted.", "success", "Draft deleted");
      await refreshCurrentView();
    } catch (error) {
      if (error.code === "UNAUTHENTICATED") return;
      state.drawerError = error.message;
      renderDrawerContent();
    }
    return;
  }

  const button = drawer.querySelector(`[data-drawer-action="${action}"]`);
  setButtonLoading(button, true, "Working...");

  const config = {
    submit: {
      path: "submit",
      successTitle: "Expense submitted",
      successMessage: "Your manager can now review this expense.",
    },
    withdraw: {
      path: "withdraw",
      successTitle: "Expense withdrawn",
      successMessage: "The expense is back in draft so you can edit it.",
    },
    reopen: {
      path: "reopen",
      successTitle: "Expense reopened",
      successMessage: "The rejection reason was cleared and the expense is a draft again.",
    },
    approve: {
      path: "approve",
      successTitle: "Expense approved",
      successMessage: "The approval was recorded in the audit trail.",
    },
    reimburse: {
      path: "reimburse",
      successTitle: "Reimbursement issued",
      successMessage: "The expense is now marked as reimbursed.",
    },
  }[action];

  if (!config) return;

  try {
    const updated = await apiFetch(`/api/expenses/${encodeURIComponent(expense.id)}/${config.path}`, {
      method: "POST",
    });
    if (state.drawerExpenseId === expense.id) {
      state.drawerExpense = updated;
      state.drawerError = "";
      renderDrawerContent();
    }
    if (action === "approve" && updated.status === "pending_finance") {
      toast("Approved and sent to Finance for final approval.", "success", "Escalated to Finance");
    } else if (action === "reimburse") {
      toast(
        `Reimbursement ${updated.reimbursementRef} was recorded.`,
        "success",
        "Reimbursement issued",
      );
    } else {
      toast(config.successMessage, "success", config.successTitle);
    }
    await refreshCurrentView();
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") return;
    state.drawerError = error.message;
    renderDrawerContent();
  }
}

/* --------------------------------------------------------------------------
   Reject modal
   -------------------------------------------------------------------------- */

function openRejectModal(expenseId, title) {
  state.rejectTargetId = expenseId;
  state.rejectTargetTitle = title;
  $("reject-form").reset();
  clearFieldErrors($("reject-form"));
  showBanner("reject-error", "");
  $("reject-char-count").textContent = "0 / 500";
  $("reject-context").textContent = `Rejecting "${title}". Explain what needs to change before this can be approved.`;
  openDialog($("reject-modal"));
  window.setTimeout(() => $("reject-reason").focus(), 30);
}

async function handleRejectSubmit(event) {
  event.preventDefault();
  if (!state.rejectTargetId) return;
  clearFieldErrors($("reject-form"));
  showBanner("reject-error", "");
  const reason = $("reject-reason").value.trim();
  if (reason.length < 10) {
    const message =
      reason.length === 0
        ? "Enter a reason of at least 10 characters."
        : `Reason must be at least 10 characters (currently ${reason.length}).`;
    showBanner("reject-error", CORRECT_FIELDS_MESSAGE);
    markFieldInvalid($("reject-reason"), $("err-reject-reason"), message);
    $("reject-reason").focus();
    return;
  }
  const submit = $("reject-submit");
  setButtonLoading(submit, true, "Rejecting...");
  const expenseId = state.rejectTargetId;
  try {
    await apiFetch(`/api/expenses/${encodeURIComponent(expenseId)}/reject`, {
      method: "POST",
      body: { reason },
    });
    closeDialog($("reject-modal"));
    toast("The employee can reopen the draft, make changes, and resubmit.", "success", "Expense rejected");
    if (state.drawerExpenseId === expenseId && $("expense-drawer").open) {
      state.drawerError = "";
      await refreshDrawer();
    }
    await refreshCurrentView();
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") return;
    showBanner("reject-error", error.message);
    if (error.code === "REJECTION_REASON_TOO_SHORT") {
      markFieldInvalid($("reject-reason"), $("err-reject-reason"), error.message);
    }
  } finally {
    // The modal is reused for the next rejection, so the button must leave
    // its "Rejecting..." state on success as well as on failure.
    setButtonLoading(submit, false);
  }
}

/* --------------------------------------------------------------------------
   Confirm modal
   -------------------------------------------------------------------------- */

let confirmResolver = null;

function confirmAction({ title, message, confirmLabel = "Confirm", danger = true }) {
  return new Promise((resolve) => {
    confirmResolver = resolve;
    $("confirm-title").textContent = title;
    $("confirm-message").textContent = message;
    const ok = $("confirm-ok-btn");
    ok.textContent = confirmLabel;
    ok.className = danger ? "btn btn-danger" : "btn btn-primary";
    openDialog($("confirm-modal"));
    window.setTimeout(() => ok.focus(), 30);
  });
}

function settleConfirm(value) {
  const resolver = confirmResolver;
  confirmResolver = null;
  if (resolver) resolver(value);
}

function closeAllDialogs() {
  document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
  mountToastRegion();
  settleConfirm(false);
}

/* --------------------------------------------------------------------------
   Table action handlers (approve / reimburse from queue tables)
   -------------------------------------------------------------------------- */

async function handleQueueApprove(button) {
  const id = button.dataset.approveExpense;
  if (!id) return;
  const errorContainer = $("view-approvals").hidden ? "finance-error" : "approvals-error";
  showBanner(errorContainer, "");
  setButtonLoading(button, true, "Approving...");
  try {
    const updated = await apiFetch(`/api/expenses/${encodeURIComponent(id)}/approve`, {
      method: "POST",
    });
    if (updated.status === "pending_finance") {
      toast("Approved and sent to Finance for final approval.", "success", "Escalated to Finance");
    } else {
      toast("The approval was recorded in the audit trail.", "success", "Expense approved");
    }
    await refreshCurrentView();
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") return;
    showBanner(errorContainer, error.message);
    toast(error.message, "error", "Could not approve expense");
    setButtonLoading(button, false);
  }
}

async function handleQueueReimburse(button) {
  const id = button.dataset.reimburseExpense;
  if (!id) return;
  showBanner("finance-error", "");
  setButtonLoading(button, true, "Reimbursing...");
  try {
    const updated = await apiFetch(`/api/expenses/${encodeURIComponent(id)}/reimburse`, {
      method: "POST",
    });
    toast(
      `Reimbursement ${updated.reimbursementRef} was recorded.`,
      "success",
      "Reimbursement issued",
    );
    await refreshCurrentView();
  } catch (error) {
    if (error.code === "UNAUTHENTICATED") return;
    showBanner("finance-error", error.message);
    toast(error.message, "error", "Could not issue reimbursement");
    setButtonLoading(button, false);
  }
}

/* --------------------------------------------------------------------------
   Global event wiring
   -------------------------------------------------------------------------- */

function bindEvents() {
  // Auth tabs & forms
  document.querySelectorAll("[data-auth-tab]").forEach((button) => {
    button.addEventListener("click", () => switchAuthTab(button.dataset.authTab));
  });
  $("login-form").addEventListener("submit", handleLoginSubmit);
  $("register-form").addEventListener("submit", handleRegisterSubmit);
  document.querySelectorAll("[data-demo-email]").forEach((button) => {
    button.addEventListener("click", () => fillDemoAccount(button));
  });
  document.querySelectorAll("#login-form input, #register-form input, #register-form select").forEach((input) => {
    input.addEventListener("input", (event) => {
      const field = event.target.closest(".field");
      if (field) {
        field.classList.remove("invalid");
        const errorNode = field.querySelector(".field-error");
        if (errorNode) errorNode.textContent = "";
      }
      event.target.removeAttribute("aria-invalid");
    });
  });

  // Sign out (sidebar button)
  document.querySelectorAll(".js-sign-out").forEach((button) => {
    button.addEventListener("click", handleSignOut);
  });

  // Navigation
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.addEventListener("click", () => navigate(item.dataset.view));
  });
  $("menu-toggle").addEventListener("click", openMobileSidebar);
  $("sidebar-close").addEventListener("click", closeMobileSidebar);
  $("sidebar-backdrop").addEventListener("click", closeMobileSidebar);
  window.addEventListener("hashchange", () => {
    if (!state.user) return;
    const view = (window.location.hash || "").replace(/^#\/?/, "");
    const target = allowedViews().includes(view) ? view : "dashboard";
    if (target !== state.view) navigate(target);
    // An unknown or disallowed hash must not stay in the address bar.
    else setViewHash(target);
  });

  // Dashboard month picker
  $("budget-month").addEventListener("change", () => {
    state.budgetMonth = $("budget-month").value || currentUtcMonth();
    $("budget-month").value = state.budgetMonth;
    loadDashboard();
  });

  // Filter form
  $("filter-form").addEventListener("submit", (event) => {
    event.preventDefault();
    applyFilters();
  });
  $("filter-search").addEventListener(
    "input",
    debounce(() => {
      if (state.view === "expenses" && state.user) applyFilters();
    }, 260),
  );
  $("filter-search").addEventListener("search", () => {
    if (state.view === "expenses" && state.user) applyFilters();
  });
  for (const id of ["filter-status", "filter-category", "filter-department"]) {
    $(id).addEventListener("change", () => {
      if (state.user) applyFilters();
    });
  }
  $("clear-filters").addEventListener("click", () => {
    if (state.user) clearFilters();
  });

  // Queue refresh / export
  $("refresh-approvals").addEventListener("click", () => loadApprovals());
  $("export-csv-btn").addEventListener("click", exportCsv);

  // Expense modal
  $("expense-form").addEventListener("submit", handleExpenseSubmit);
  $("expense-category").addEventListener("change", () => {
    updateCategoryCapHint();
    const field = $("expense-category").closest(".field");
    if (field) field.classList.remove("invalid");
    $("err-expense-category").textContent = "";
  });
  $("expense-notes").addEventListener("input", updateNotesCount);
  $("expense-form")
    .querySelectorAll("input, select, textarea")
    .forEach((input) => input.addEventListener("input", clearFieldErrorOnInput));

  // Reject modal
  $("reject-form").addEventListener("submit", handleRejectSubmit);
  $("reject-reason").addEventListener("input", () => {
    const value = $("reject-reason").value;
    $("reject-char-count").textContent = `${value.length} / 500`;
    const field = $("reject-reason").closest(".field");
    if (field) field.classList.remove("invalid");
    $("reject-reason").removeAttribute("aria-invalid");
    $("err-reject-reason").textContent = "";
  });

  // Dialog close events (Escape closes a dialog without going through closeDialog)
  document.querySelectorAll("dialog").forEach((dialog) => {
    dialog.addEventListener("close", mountToastRegion);
  });
  $("expense-drawer").addEventListener("close", () => {
    state.drawerExpenseId = null;
    state.drawerExpense = null;
    state.drawerError = "";
  });
  $("reject-modal").addEventListener("close", () => {
    state.rejectTargetId = null;
  });
  $("confirm-modal").addEventListener("close", () => {
    if (confirmResolver) settleConfirm(false);
  });

  // Confirm modal buttons
  $("confirm-modal").querySelectorAll("[data-confirm]").forEach((button) => {
    button.addEventListener("click", () => {
      const accepted = button.dataset.confirm === "ok";
      settleConfirm(accepted);
      closeDialog($("confirm-modal"));
    });
  });

  // Delegated clicks: new expense, goto, table rows, queue buttons
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const closeBtn = target.closest("[data-close-dialog]");
    if (closeBtn) {
      closeDialog($(closeBtn.dataset.closeDialog));
      return;
    }

    const newExpense = target.closest('[data-action="new-expense"]');
    if (newExpense && state.user) {
      openExpenseModal();
      return;
    }

    const gotoBtn = target.closest("[data-goto]");
    if (gotoBtn && state.user) {
      navigate(gotoBtn.dataset.goto);
      return;
    }

    if (!state.user) return;

    const approveBtn = target.closest("[data-approve-expense]");
    if (approveBtn) {
      handleQueueApprove(approveBtn);
      return;
    }

    const rejectBtn = target.closest("[data-reject-expense]");
    if (rejectBtn) {
      const row = rejectBtn.closest("tr[data-expense-id]");
      const titleNode = row ? row.querySelector(".row-title") : null;
      const titleText = titleNode ? titleNode.textContent : "this expense";
      openRejectModal(rejectBtn.dataset.rejectExpense, titleText);
      return;
    }

    const reimburseBtn = target.closest("[data-reimburse-expense]");
    if (reimburseBtn) {
      handleQueueReimburse(reimburseBtn);
      return;
    }

    const emptyClear = target.closest("#empty-clear-filters");
    if (emptyClear) {
      clearFilters();
      return;
    }

    const openBtn = target.closest("[data-open-expense]");
    if (openBtn) {
      openExpenseDrawer(openBtn.dataset.openExpense);
      return;
    }

    const row = target.closest("tr.expense-row");
    if (row && !target.closest("button, a, input, select, textarea, label")) {
      openExpenseDrawer(row.dataset.expenseId);
    }
  });
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */

async function boot() {
  bindEvents();
  switchAuthTab("login");
  try {
    const data = await apiFetch("/api/auth/me", { noAuthRedirect: true });
    enterApp(data.user);
  } catch {
    // Keep the requested view in the URL so that signing in continues to it.
    showAuthScreen("", { keepHash: true });
  }
}

boot();
