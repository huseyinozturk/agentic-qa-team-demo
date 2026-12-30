// Browser end-to-end checks for the ClearLedger web interface: real headless
// Chromium (driven through the repository's `@playwright/test` dependency,
// used here as a plain library under node:test) against the real server
// process started with PORT=0 and a temporary DATA_DIR.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";

const SERVER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.ts");
const TEST_TIMEOUT = 120_000;

let child: ChildProcess;
let dataDir = "";
let baseUrl = "";
let browser: Browser;
let context: BrowserContext;
let page: Page;
let serverStderr = "";

// Console messages the application itself logs at error level, and uncaught
// page errors. Both must stay empty for the whole run.
const appErrors: string[] = [];
// Chromium logs every non-2xx fetch as "Failed to load resource" at error
// level. Those are browser network logs, not application errors; the suite
// triggers several on purpose (bad login, duplicate email, budget exceeded,
// drawer 404/403), so each one is checked to be a 4xx on an /api/ route.
const networkLogs: Array<{ status: number; url: string }> = [];
let postExpenseRequests = 0;
let rejectRequests = 0;

function watch(target: Page): void {
  target.on("console", (message) => {
    if (message.type() !== "error") return;
    const network = /^Failed to load resource: the server responded with a status of (\d{3})/.exec(message.text());
    if (network) {
      networkLogs.push({ status: Number(network[1]), url: message.location().url });
      return;
    }
    appErrors.push(`console.error: ${message.text()} (${message.location().url})`);
  });
  target.on("pageerror", (error) => appErrors.push(`pageerror: ${error.message}`));
  target.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname === "/api/expenses") postExpenseRequests += 1;
    if (request.method() === "POST" && url.pathname.endsWith("/reject")) rejectRequests += 1;
  });
}

// ---------------------------------------------------------------- API helpers (test setup only)

async function api(method: string, route: string, options: { token?: string; body?: unknown } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

async function apiToken(email: string, password: string): Promise<string> {
  const response = await api("POST", "/api/auth/login", { body: { email, password } });
  assert.equal(response.status, 200);
  return response.json.token;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

async function apiExpense(token: string, fields: Record<string, unknown>, submit = true): Promise<any> {
  const created = await api("POST", "/api/expenses", {
    token,
    body: { category: "office", merchant: "Seeded Merchant", receiptRef: "RCPT-SETUP", expenseDate: todayUtc(), ...fields },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  if (!submit) return created.json;
  const submitted = await api("POST", `/api/expenses/${created.json.id}/submit`, { token });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  return submitted.json;
}

async function expenseByTitle(token: string, title: string): Promise<any> {
  const list = await api("GET", `/api/expenses?limit=100&search=${encodeURIComponent(title)}`, { token });
  const match = list.json.items.filter((expense: any) => expense.title === title);
  assert.equal(match.length, 1, `exactly one expense titled ${title}`);
  return match[0];
}

// ---------------------------------------------------------------- UI helpers

async function eventually(check: () => Promise<boolean> | boolean, message: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  let last: unknown = null;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${message}${last ? ` (last error: ${(last as Error).message})` : ""}`);
}

async function textOf(locator: Locator): Promise<string> {
  return ((await locator.textContent()) ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Run an action and wait for a new toast with this title. Toasts expire after
 * a few seconds, so counting them is racy (an older toast with the same title
 * can disappear just as the new one appears); toasts already on screen are
 * marked first and only an unmarked toast counts.
 */
async function expectToast(target: Page, title: string, action: () => Promise<void>): Promise<Locator> {
  await target.evaluate(() => {
    for (const node of document.querySelectorAll("#toast-region .toast")) node.setAttribute("data-e2e-seen", "");
  });
  await action();
  const heading = target.locator("strong", { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) });
  const fresh = target.getByTestId("toast-region").locator(".toast:not([data-e2e-seen])").filter({ has: heading });
  try {
    await fresh.first().waitFor({ state: "attached", timeout: 10_000 });
  } catch {
    assert.fail(`toast "${title}" should appear`);
  }
  return fresh.last();
}

async function noHorizontalOverflow(target: Page, where: string): Promise<void> {
  const sizes = await target.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  assert.ok(sizes.scroll <= sizes.inner, `${where}: scrollWidth ${sizes.scroll} > innerWidth ${sizes.inner}`);
}

async function signInWithDemo(target: Page, name: string, email: string, password: string): Promise<void> {
  const loginScreen = target.getByTestId("login-screen");
  await loginScreen.waitFor({ state: "visible" });
  await target.locator("li.demo-account", { hasText: name }).getByRole("button", { name: "Use" }).click();
  assert.equal(await target.locator("#login-email").inputValue(), email);
  assert.equal(await target.locator("#login-password").inputValue(), password);
  assert.equal(await target.evaluate(() => document.activeElement?.id), "login-submit", "Use focuses the Sign in button");
  await target.getByRole("button", { name: "Sign in", exact: true }).click();
  await target.getByTestId("app-shell").waitFor({ state: "visible" });
  await target.getByRole("heading", { name: `Welcome back, ${name.split(" ")[0]}` }).waitFor();
}

async function signOut(target: Page): Promise<void> {
  await target.getByRole("button", { name: "Sign out" }).click();
  await target.getByTestId("login-screen").waitFor({ state: "visible" });
  await target.getByTestId("app-shell").waitFor({ state: "hidden" });
}

async function goTo(target: Page, label: RegExp, testId: string): Promise<Locator> {
  await target.getByRole("navigation", { name: "Workspace sections" }).getByRole("button", { name: label }).click();
  const view = target.getByTestId(testId);
  await view.waitFor({ state: "visible" });
  await eventually(async () => (await view.locator(".loading-state").count()) === 0, `${testId} finished loading`);
  return view;
}

function drawer(target: Page): Locator {
  return target.getByTestId("expense-drawer");
}

async function openDrawer(scope: Locator, title: string): Promise<Locator> {
  await scope.getByRole("button", { name: title, exact: true }).first().click();
  const panel = drawer(scope.page());
  await panel.waitFor({ state: "visible" });
  await eventually(async () => (await textOf(panel.getByRole("heading", { level: 3 }))) === title, `drawer shows ${title}`);
  return panel;
}

async function drawerStatus(panel: Locator): Promise<string> {
  return textOf(panel.locator(".drawer-hero .status-pill"));
}

async function closeDrawer(target: Page): Promise<void> {
  await drawer(target).getByRole("button", { name: "Close expense details" }).click();
  await drawer(target).waitFor({ state: "hidden" });
}

function rowsOf(scope: Locator, text?: string): Locator {
  const rows = scope.locator("tbody tr");
  return text ? rows.filter({ hasText: text }) : rows;
}

// ---------------------------------------------------------------- lifecycle

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clearledger-ui-"));
  child = spawn(process.execPath, [SERVER_PATH], {
    env: { PORT: "0", HOST: "127.0.0.1", DATA_DIR: dataDir, SESSION_SECRET: "ui-e2e-session-secret" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    serverStderr += String(chunk);
  });
  baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${serverStderr}`)), 15_000);
    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
      const match = /ClearLedger listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        assert.notEqual(match[2], "0", "PORT=0 resolves to a real ephemeral port");
        resolve(match[1]);
      }
    });
    child.on("exit", (code) => reject(new Error(`server exited early with ${code}: ${serverStderr}`)));
  });
  assert.ok(fs.existsSync(path.join(dataDir, "store.json")), "the store is seeded into DATA_DIR");
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true, reducedMotion: "reduce" });
  page = await context.newPage();
  watch(page);
});

after(async () => {
  await browser?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- authentication

test("auth: validation, invalid login, demo accounts, sign out, and registration", { timeout: TEST_TIMEOUT }, async () => {
  await page.goto(baseUrl);
  await page.getByTestId("login-screen").waitFor({ state: "visible" });
  assert.equal(await page.title(), "Sign in · ClearLedger");

  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Please correct the highlighted fields." }).waitFor();
  assert.equal(await textOf(page.locator("#login-email-error")), "Enter your email address.");
  assert.equal(await textOf(page.locator("#login-password-error")), "Enter your password.");

  await page.locator("#login-email").fill("alice@example.test");
  assert.equal(await textOf(page.locator("#login-email-error")), "", "typing clears the field error");
  await page.locator("#login-password").fill("NotThePassword1");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Invalid email or password." }).waitFor();
  assert.equal(await page.getByTestId("app-shell").isVisible(), false);

  await signInWithDemo(page, "Alice Chen", "alice@example.test", "EmployeePass123!");
  assert.equal(await textOf(page.locator("#sidebar-user-meta")), "Employee · Engineering");
  assert.equal(await page.getByRole("button", { name: /^Approval Queue/ }).isVisible(), false, "employees have no approval queue");
  await signOut(page);
  assert.equal(await page.evaluate(() => fetch("/api/auth/me").then((response) => response.status)), 401, "sign out clears the session cookie");

  await page.getByRole("tab", { name: "Create account" }).click();
  const registerForm = page.locator("#register-form");
  await registerForm.waitFor({ state: "visible" });
  await registerForm.getByLabel("Full name").fill("Riley Quinn");
  await registerForm.getByLabel("Work email").fill("riley@example.test");
  await registerForm.getByLabel("Department").selectOption("Design");
  await registerForm.getByLabel("Password").fill("short");
  await registerForm.getByRole("button", { name: "Create account" }).click();
  assert.equal(await textOf(page.locator("#register-password-error")), "Password must be at least 10 characters.");
  await registerForm.getByLabel("Password").fill("RileyPass123!");
  await registerForm.getByRole("button", { name: "Create account" }).click();
  await page.getByTestId("app-shell").waitFor({ state: "visible" });
  await page.getByRole("heading", { name: "Welcome back, Riley" }).waitFor();
  assert.equal(await textOf(page.locator("#sidebar-user-meta")), "Employee · Design");
  await signOut(page);

  await page.getByRole("tab", { name: "Create account" }).click();
  await registerForm.getByLabel("Full name").fill("Riley Again");
  await registerForm.getByLabel("Work email").fill("RILEY@example.test");
  await registerForm.getByLabel("Password").fill("AnotherPass123!");
  await registerForm.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("alert").filter({ hasText: "An account with this email already exists." }).waitFor();
  await page.getByRole("tab", { name: "Sign in" }).click();
});

// ---------------------------------------------------------------- employee

test("employee: create with validation, receipt rule, edit, submit, withdraw, resubmit, delete", { timeout: TEST_TIMEOUT }, async () => {
  await signInWithDemo(page, "Alice Chen", "alice@example.test", "EmployeePass123!");
  const view = await goTo(page, /^My Expenses/, "expenses-view");
  await rowsOf(view).first().waitFor();

  await view.getByRole("button", { name: "New expense" }).click();
  const modal = page.getByTestId("expense-modal");
  await modal.waitFor({ state: "visible" });
  assert.equal(await textOf(modal.getByRole("heading", { level: 3 })), "New expense");
  assert.equal(await modal.getByLabel("Expense date").inputValue(), todayUtc());
  const hint = modal.locator("#category-cap-hint");
  assert.equal(await textOf(hint), "Meals expenses are capped at $75.00 per expense.");
  for (const [value, text] of [
    ["travel", "Travel expenses are capped at $2,500.00 per expense."],
    ["office", "Office expenses are capped at $300.00 per expense."],
    ["software", "Software expenses are capped at $500.00 per expense."],
    ["other", "Other expenses are capped at $1,000.00 per expense."],
    ["meals", "Meals expenses are capped at $75.00 per expense."],
  ]) {
    await modal.getByLabel("Category", { exact: true }).selectOption(value);
    assert.equal(await textOf(hint), text);
  }

  const postsBefore = postExpenseRequests;
  await modal.getByRole("button", { name: "Save draft" }).click();
  assert.equal(await textOf(modal.locator("#err-expense-title")), "Title must be between 3 and 120 characters.");
  assert.equal(await textOf(modal.locator("#err-expense-merchant")), "Merchant must be between 2 and 80 characters.");
  assert.equal(await textOf(modal.locator("#err-expense-amount")), "Enter an amount.");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "expense-title", "focus moves to the first invalid field");
  await modal.getByLabel("Title", { exact: true }).fill("E2E team lunch");
  await modal.getByLabel("Merchant").fill("Green Bowl Kitchen");
  await modal.getByLabel("Amount (USD)").fill("80.00");
  await modal.getByRole("button", { name: "Save draft" }).click();
  assert.equal(await textOf(modal.locator("#err-expense-amount")), "Meals expenses are capped at $75.00 per expense.");
  await modal.getByLabel("Amount (USD)").fill("12.345");
  await modal.getByRole("button", { name: "Save draft" }).click();
  assert.equal(await textOf(modal.locator("#err-expense-amount")), "Use at most two decimal places.");
  assert.equal(postExpenseRequests, postsBefore, "no API request while client-side errors exist");

  await modal.getByLabel("Amount (USD)").fill("50.00");
  await expectToast(page, "Draft created", () => modal.getByRole("button", { name: "Save draft" }).click());
  await modal.waitFor({ state: "hidden" });
  assert.equal(postExpenseRequests, postsBefore + 1);
  const lunchRow = rowsOf(view, "E2E team lunch");
  await lunchRow.waitFor();
  assert.match(await textOf(lunchRow), /\$50\.00 Draft/);

  // $50.00 without a receipt cannot be submitted.
  let panel = await openDrawer(view, "E2E team lunch");
  assert.equal(await drawerStatus(panel), "Draft");
  await panel.getByText("A receipt reference is required before this expense can be submitted").waitFor();
  await panel.getByRole("button", { name: "Submit for approval" }).click();
  await eventually(
    async () => (await textOf(panel.locator("#drawer-alert"))) === "A receipt reference is required to submit expenses of $50.00 or more.",
    "drawer shows the RECEIPT_REQUIRED error",
  );
  assert.equal(await drawerStatus(panel), "Draft");

  // Edit the draft to add a receipt.
  await panel.getByRole("button", { name: "Edit draft" }).click();
  await drawer(page).waitFor({ state: "hidden" });
  await modal.waitFor({ state: "visible" });
  assert.equal(await textOf(modal.getByRole("heading", { level: 3 })), "Edit draft");
  assert.equal(await modal.getByLabel("Amount (USD)").inputValue(), "50.00");
  assert.equal(await modal.getByLabel("Title", { exact: true }).inputValue(), "E2E team lunch");
  await modal.getByLabel(/^Receipt reference/).fill("RCPT-E2E-1");
  await expectToast(page, "Changes saved", () => modal.getByRole("button", { name: "Save changes" }).click());
  await modal.waitFor({ state: "hidden" });

  // Submit, withdraw, resubmit.
  panel = await openDrawer(view, "E2E team lunch");
  await panel.getByText("RCPT-E2E-1", { exact: true }).waitFor();
  await expectToast(page, "Expense submitted", () => panel.getByRole("button", { name: "Submit for approval" }).click());
  await eventually(async () => (await drawerStatus(panel)) === "Submitted", "status becomes Submitted");
  await expectToast(page, "Expense withdrawn", () => panel.getByRole("button", { name: "Withdraw to draft" }).click());
  await eventually(async () => (await drawerStatus(panel)) === "Draft", "status returns to Draft");
  await expectToast(page, "Expense submitted", () => panel.getByRole("button", { name: "Submit for approval" }).click());
  await eventually(async () => (await drawerStatus(panel)) === "Submitted", "status is Submitted again");
  assert.equal(await textOf(panel.locator(".drawer-section h4", { hasText: "Audit trail" }).locator("span")), "5 events");
  assert.deepEqual(
    (await panel.locator(".timeline-title strong").allTextContents()).map((text) => text.trim()),
    ["Submitted", "Withdrawn", "Submitted", "Updated", "Created"],
  );
  await closeDrawer(page);

  // Delete: cancel keeps the draft, confirm removes it.
  await view.getByRole("button", { name: "New expense" }).click();
  await modal.getByLabel("Title", { exact: true }).fill("E2E draft to delete");
  await modal.getByLabel("Merchant").fill("Corner Market");
  await modal.getByLabel("Amount (USD)").fill("12.00");
  await expectToast(page, "Draft created", () => modal.getByRole("button", { name: "Save draft" }).click());
  await rowsOf(view, "E2E draft to delete").waitFor();
  panel = await openDrawer(view, "E2E draft to delete");
  await panel.getByRole("button", { name: "Delete draft" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete this draft?" });
  await confirm.waitFor({ state: "visible" });
  assert.equal(await textOf(confirm.locator("#confirm-message")), '"E2E draft to delete" will be permanently removed. This cannot be undone.');
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await confirm.waitFor({ state: "hidden" });
  assert.equal(await panel.isVisible(), true, "cancel leaves the drawer open");
  assert.equal(await textOf(panel.getByRole("heading", { level: 3 })), "E2E draft to delete");
  await panel.getByRole("button", { name: "Delete draft" }).click();
  await confirm.waitFor({ state: "visible" });
  await expectToast(page, "Draft deleted", () => confirm.getByRole("button", { name: "Delete draft" }).click());
  await drawer(page).waitFor({ state: "hidden" });
  await eventually(async () => (await rowsOf(view, "E2E draft to delete").count()) === 0, "deleted draft leaves the list");
});

test("employee: hostile text renders as text and never executes", { timeout: TEST_TIMEOUT }, async () => {
  const view = page.getByTestId("expenses-view");
  const title = `<img src=x onerror="window.__xss=1">`;
  const merchant = `"><script>window.__xss=2</script>`;
  const notes = `</textarea><svg onload="window.__xss=3"></svg>`;
  const comment = `<b onmouseover="window.__xss=4">bold?</b><img src=x onerror="window.__xss=5">`;

  await view.getByRole("button", { name: "New expense" }).click();
  const modal = page.getByTestId("expense-modal");
  await modal.getByLabel("Title", { exact: true }).fill(title);
  await modal.getByLabel("Merchant").fill(merchant);
  await modal.getByLabel("Amount (USD)").fill("5.00");
  await modal.getByLabel(/^Notes/).fill(notes);
  await expectToast(page, "Draft created", () => modal.getByRole("button", { name: "Save draft" }).click());
  await view.getByText(title, { exact: true }).waitFor();
  await view.getByText(merchant, { exact: true }).waitFor();

  const panel = await openDrawer(view, title);
  assert.equal(await textOf(panel.locator(".notes-box")), notes);
  await panel.getByRole("button", { name: "Post comment" }).click();
  assert.equal(await textOf(panel.locator("#comment-error")), "Write a comment before posting.");
  await panel.getByLabel("Add a comment").fill(comment);
  await expectToast(page, "Comment posted", () => panel.getByRole("button", { name: "Post comment" }).click());
  await panel.locator(".comment-body", { hasText: "bold?" }).waitFor();
  assert.equal(await textOf(panel.locator(".comment-body")), comment);
  await panel.locator(".comment-body").hover();

  const injected = await page.evaluate(() => ({
    flag: (window as any).__xss,
    handlers: document.querySelectorAll("[onerror], [onload], [onmouseover]").length,
    images: document.querySelectorAll('img[src="x"]').length,
    inlineScripts: document.querySelectorAll("script:not([src])").length,
  }));
  assert.deepEqual(injected, { flag: undefined, handlers: 0, images: 0, inlineScripts: 0 });
  await closeDrawer(page);
});

test("employee: search, filters, empty state, and clear filters", { timeout: TEST_TIMEOUT }, async () => {
  const view = page.getByTestId("expenses-view");
  const allRows = await rowsOf(view).count();
  assert.ok(allRows >= 6);

  await page.locator("#filter-search").fill("E2E team");
  await eventually(async () => (await rowsOf(view).count()) === 1, "debounced search narrows to one row");
  assert.match(await textOf(rowsOf(view).first()), /E2E team lunch/);

  await page.locator("#filter-status").selectOption("draft");
  await view.getByRole("heading", { name: "No expenses match your filters" }).waitFor();
  assert.equal(await textOf(page.locator("#expenses-pagination")), "No expenses to show");

  await view.locator(".empty-state").getByRole("button", { name: "Clear filters" }).click();
  await eventually(async () => (await rowsOf(view).count()) === allRows, "clear filters restores every row");
  assert.equal(await page.locator("#filter-search").inputValue(), "");
  assert.equal(await page.locator("#filter-status").inputValue(), "");

  await page.locator("#filter-category").selectOption("travel");
  await eventually(async () => (await rowsOf(view).count()) === 1, "category filter");
  assert.match(await textOf(rowsOf(view).first()), /Q4 product summit travel/);
  await page.getByRole("search").getByRole("button", { name: "Clear filters" }).click();
  await eventually(async () => (await rowsOf(view).count()) === allRows, "toolbar clear filters");
  await signOut(page);
});

test("pagination: 10 per page, and deleting the only row on the last page returns to the last full page", { timeout: TEST_TIMEOUT }, async () => {
  const riley = await apiToken("riley@example.test", "RileyPass123!");
  for (let index = 1; index <= 11; index += 1) {
    await apiExpense(riley, { title: `Pagination draft ${String(index).padStart(2, "0")}`, amountCents: 1_000 + index }, false);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  await page.locator("#login-email").fill("riley@example.test");
  await page.locator("#login-password").fill("RileyPass123!");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByTestId("app-shell").waitFor({ state: "visible" });
  const view = await goTo(page, /^My Expenses/, "expenses-view");
  const footer = page.locator("#expenses-pagination");
  await eventually(async () => (await textOf(footer)).startsWith("Showing 1–10 of 11 expenses"), "first page footer");
  assert.match(await textOf(footer), /Page 1 of 2/);
  assert.equal(await rowsOf(view).count(), 10);
  assert.equal(await footer.getByRole("button", { name: "Previous" }).isDisabled(), true);

  await footer.getByRole("button", { name: "Next" }).click();
  await eventually(async () => (await textOf(footer)).startsWith("Showing 11–11 of 11 expenses"), "second page footer");
  assert.match(await textOf(footer), /Page 2 of 2/);
  assert.equal(await footer.getByRole("button", { name: "Next" }).isDisabled(), true);
  assert.equal(await rowsOf(view).count(), 1);
  assert.match(await textOf(rowsOf(view).first()), /Pagination draft 01/);

  const panel = await openDrawer(view, "Pagination draft 01");
  await panel.getByRole("button", { name: "Delete draft" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete this draft?" });
  await expectToast(page, "Draft deleted", () => confirm.getByRole("button", { name: "Delete draft" }).click());
  await eventually(async () => (await textOf(footer)).startsWith("Showing 1–10 of 10 expenses"), "the list falls back to the last page with rows");
  assert.match(await textOf(footer), /Page 1 of 1/);
  assert.equal(await rowsOf(view).count(), 10);
  assert.equal(await view.getByRole("heading", { name: /No expenses/ }).count(), 0, "no empty state while expenses exist");
  await signOut(page);
});

// ---------------------------------------------------------------- manager

test("manager: queue excludes own expense, two rejections in a row, approve and escalate", { timeout: TEST_TIMEOUT }, async () => {
  const alice = await apiToken("alice@example.test", "EmployeePass123!");
  const bob = await apiToken("bob@example.test", "ManagerPass123!");
  const rejectFirst = await apiExpense(alice, { title: "Reject me first", category: "meals", amountCents: 2_000 });
  const rejectSecond = await apiExpense(alice, { title: "Reject me second", amountCents: 3_000 });
  const atThreshold = await apiExpense(alice, { title: "Approve at threshold", category: "other", amountCents: 100_000 });
  const overThreshold = await apiExpense(alice, { title: "Approve and escalate", category: "travel", amountCents: 120_000 });
  await apiExpense(bob, { title: "Bob own submission", amountCents: 2_500 });

  await signInWithDemo(page, "Bob Patel", "bob@example.test", "ManagerPass123!");
  const submitted = await api("GET", "/api/expenses?status=submitted&limit=100", { token: bob });
  const expectedBadge = submitted.json.items.filter((expense: any) => expense.ownerId !== submitted.json.items.find((e: any) => e.title === "Bob own submission").ownerId).length;
  const badge = page.locator("#nav-approvals-badge");
  await eventually(async () => (await textOf(badge)) === String(expectedBadge), `approval badge shows ${expectedBadge}`);

  const view = await goTo(page, /^Approval Queue/, "approval-queue-view");
  const waiting = view.locator("#approvals-table-wrap");
  for (const title of ["Reject me first", "Reject me second", "Approve at threshold", "Approve and escalate", "E2E team lunch", "Cloud staging environments"]) {
    assert.equal(await rowsOf(waiting, title).count(), 1, `${title} is waiting for Bob`);
  }
  assert.equal(await rowsOf(waiting, "Bob own submission").count(), 0, "the manager's own submission is not actionable");
  assert.equal(await textOf(view.getByRole("button", { name: "Approve & escalate: Approve and escalate" })), "Approve & escalate");
  assert.equal(await textOf(view.getByRole("button", { name: "Approve: Approve at threshold" })), "Approve");

  const rejectDialog = page.getByRole("dialog", { name: "Reject expense" });
  const rejectButton = page.locator("#reject-submit");

  // First rejection, including client-side validation that sends nothing.
  await view.getByRole("button", { name: "Reject: Reject me first" }).click();
  await rejectDialog.waitFor({ state: "visible" });
  assert.equal(await textOf(rejectDialog.locator("#reject-context")), 'Rejecting "Reject me first". Explain what needs to change before this can be approved.');
  const rejectsBefore = rejectRequests;
  await rejectDialog.getByLabel("Reason for rejection").fill("too short");
  await rejectButton.click();
  assert.equal(await textOf(rejectDialog.locator("#err-reject-reason")), "Reason must be at least 10 characters (currently 9).");
  assert.equal(rejectRequests, rejectsBefore, "a short reason is not sent");
  await rejectDialog.getByLabel("Reason for rejection").fill("Please attach an itemized receipt.");
  await expectToast(page, "Expense rejected", () => rejectButton.click());
  await rejectDialog.waitFor({ state: "hidden" });
  await eventually(async () => (await rowsOf(waiting, "Reject me first").count()) === 0, "first rejected row leaves the queue");

  // Second rejection straight after: the modal must start from a ready button.
  await view.getByRole("button", { name: "Reject: Reject me second" }).click();
  await rejectDialog.waitFor({ state: "visible" });
  assert.equal(await textOf(rejectButton), "Reject expense", "the submit label is reset after the previous rejection");
  assert.equal(await rejectButton.isEnabled(), true, "the submit button is enabled after the previous rejection");
  assert.equal(await textOf(rejectDialog.locator("#reject-char-count")), "0 / 500");
  assert.equal(await rejectDialog.getByLabel("Reason for rejection").inputValue(), "");
  await rejectDialog.getByLabel("Reason for rejection").fill("Office supplies need a cost center.");
  await expectToast(page, "Expense rejected", () => rejectButton.click());
  await rejectDialog.waitFor({ state: "hidden" });
  await eventually(async () => (await rowsOf(waiting, "Reject me second").count()) === 0, "second rejected row leaves the queue");
  assert.equal((await api("GET", `/api/expenses/${rejectFirst.id}`, { token: bob })).json.rejectionReason, "Please attach an itemized receipt.");
  assert.equal((await api("GET", `/api/expenses/${rejectSecond.id}`, { token: bob })).json.rejectionReason, "Office supplies need a cost center.");

  // $1,000.00 is approved directly; $1,200.00 escalates to Finance.
  await expectToast(page, "Expense approved", () => view.getByRole("button", { name: "Approve: Approve at threshold" }).click());
  await eventually(async () => (await rowsOf(waiting, "Approve at threshold").count()) === 0, "approved row leaves the queue");
  assert.equal((await api("GET", `/api/expenses/${atThreshold.id}`, { token: bob })).json.status, "approved");
  await expectToast(page, "Escalated to Finance", () => view.getByRole("button", { name: "Approve & escalate: Approve and escalate" }).click());
  await rowsOf(view.locator("#approvals-finance-wrap"), "Approve and escalate").waitFor();
  assert.equal((await api("GET", `/api/expenses/${overThreshold.id}`, { token: bob })).json.status, "pending_finance");

  // The drawer never offers approval on the manager's own expense.
  const team = await goTo(page, /^Team Expenses/, "expenses-view");
  const panel = await openDrawer(team, "Bob own submission");
  await panel.getByRole("button", { name: "Withdraw to draft" }).waitFor();
  assert.equal(await panel.getByRole("button", { name: /^Approve/ }).count(), 0);
  assert.equal(await panel.getByRole("button", { name: "Reject" }).count(), 0);
  await closeDrawer(page);
  await signOut(page);
});

// ---------------------------------------------------------------- finance

test("finance: final approval, budget-exceeded banner, reimburse, CSV export, drawer errors, session expiry", { timeout: TEST_TIMEOUT }, async () => {
  const alice = await apiToken("alice@example.test", "EmployeePass123!");
  const bob = await apiToken("bob@example.test", "ManagerPass123!");
  const carol = await apiToken("carol@example.test", "FinancePass123!");

  await signInWithDemo(page, "Carol Rivera", "carol@example.test", "FinancePass123!");
  let view = await goTo(page, /^Finance Queue/, "finance-queue-view");
  const pendingTable = view.locator("#finance-pending-wrap");
  const readyTable = view.locator("#finance-approved-wrap");
  await rowsOf(pendingTable, "Approve and escalate").waitFor();
  await rowsOf(pendingTable, "Q4 product summit travel").waitFor();

  await expectToast(page, "Expense approved", () => view.getByRole("button", { name: "Approve expense: Approve and escalate" }).click());
  await rowsOf(readyTable, "Approve and escalate").waitFor();
  assert.equal(await rowsOf(pendingTable, "Approve and escalate").count(), 0);

  // Commit Engineering spend until the seeded $1,450.00 escalation no longer fits.
  const summit = await expenseByTitle(carol, "Q4 product summit travel");
  const budgets = async () => (await api("GET", "/api/budgets", { token: carol })).json.budgets.find((budget: any) => budget.department === "Engineering");
  let remaining = (await budgets()).remainingCents;
  while (remaining >= summit.amountCents) {
    const chunk = Math.min(250_000, remaining - 100_000);
    const filler = await apiExpense(alice, { title: `Budget filler ${chunk}`, category: "travel", amountCents: chunk });
    const afterManager = await api("POST", `/api/expenses/${filler.id}/approve`, { token: bob });
    if (afterManager.json.status === "pending_finance") await api("POST", `/api/expenses/${filler.id}/approve`, { token: carol });
    remaining = (await budgets()).remainingCents;
  }
  assert.ok(remaining < summit.amountCents);

  await goTo(page, /^Dashboard/, "dashboard-view");
  view = await goTo(page, /^Finance Queue/, "finance-queue-view");
  await expectToast(page, "Could not approve expense", () => view.getByRole("button", { name: "Approve expense: Q4 product summit travel" }).click());
  const banner = view.locator("#finance-error");
  await eventually(async () => (await textOf(banner)).includes("would exceed the Engineering budget"), "persistent budget banner");
  assert.match(await textOf(banner), /Remaining budget is \$[\d,]+\.\d{2}\./);
  assert.equal(await rowsOf(pendingTable, "Q4 product summit travel").count(), 1, "the expense stays in the pending table");
  const summitAfter = await api("GET", `/api/expenses/${summit.id}`, { token: carol });
  assert.equal(summitAfter.json.status, "pending_finance");
  assert.equal(summitAfter.json.updatedAt, summit.updatedAt);
  assert.equal(summitAfter.json.auditLog.length, summit.auditLog.length);

  // Reimburse from the Ready to Reimburse table.
  const threshold = await expenseByTitle(carol, "Approve at threshold");
  const reimburseToast = await expectToast(page, "Reimbursement issued", () => view.getByRole("button", { name: "Mark as reimbursed: Approve at threshold" }).click());
  assert.match(await textOf(reimburseToast), new RegExp(`Reimbursement REIMB-${threshold.id} was recorded\\.`));
  await eventually(async () => (await rowsOf(readyTable, "Approve at threshold").count()) === 0, "reimbursed row leaves the ready table");
  const reimbursed = (await api("GET", `/api/expenses/${threshold.id}`, { token: carol })).json;
  assert.equal(reimbursed.status, "reimbursed");
  assert.equal(reimbursed.reimbursementRef, `REIMB-${threshold.id}`);

  const all = await goTo(page, /^All Expenses/, "expenses-view");
  await page.locator("#filter-search").fill("Approve at threshold");
  await eventually(async () => (await rowsOf(all).count()) === 1, "search finds the reimbursed expense");
  const panel = await openDrawer(all, "Approve at threshold");
  assert.match(await textOf(panel.locator(".reimburse-box")), new RegExp(`Reference REIMB-${threshold.id}`));
  assert.equal(await panel.locator(".drawer-actions button").count(), 0, "no further actions after reimbursement");
  await closeDrawer(page);
  await page.getByRole("search").getByRole("button", { name: "Clear filters" }).click();

  // CSV export for the selected month, then for all months.
  view = await goTo(page, /^Finance Queue/, "finance-queue-view");
  const month = todayUtc().slice(0, 7);
  assert.equal(await page.locator("#export-month").inputValue(), month);
  let download = await expectToast(page, "CSV export ready", async () => {
    const [file] = await Promise.all([page.waitForEvent("download"), view.getByRole("button", { name: "Export CSV" }).click()]);
    assert.equal(file.suggestedFilename(), `clearledger-expenses-${month}.csv`);
    const csv = fs.readFileSync((await file.path()) as string, "utf8");
    const lines = csv.split("\r\n");
    assert.equal(lines[0], "id,title,merchant,category,department,amount_usd,expense_date,status,owner_email,reimbursement_ref");
    assert.equal(lines.at(-1), "", "every row ends with CRLF");
    assert.ok(csv.includes(`${threshold.id},Approve at threshold,Seeded Merchant,other,Engineering,1000.00,${todayUtc()},reimbursed,alice@example.test,REIMB-${threshold.id}\r\n`));
    for (const line of lines.slice(1, -1)) assert.match(line, /,(approved|reimbursed),[^,]*@example\.test,/);
  });
  assert.ok(download);
  await page.locator("#export-month").fill("");
  download = await expectToast(page, "CSV export ready", async () => {
    const [file] = await Promise.all([page.waitForEvent("download"), view.getByRole("button", { name: "Export CSV" }).click()]);
    assert.equal(file.suggestedFilename(), "clearledger-expenses-all.csv");
  });
  assert.equal(await view.getByRole("button", { name: "Export CSV" }).isEnabled(), true);

  // The drawer shows load failures instead of spinning forever.
  for (const [status, error, message] of [
    [404, "NOT_FOUND", "Expense not found."],
    [403, "FORBIDDEN", "You do not have access to this expense."],
  ] as const) {
    const url = `${baseUrl}/api/expenses/${summit.id}`;
    await page.route(url, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error, message }) })
        : route.continue(),
    );
    await pendingTable.getByRole("button", { name: "Q4 product summit travel", exact: true }).click();
    const failed = drawer(page);
    await failed.waitFor({ state: "visible" });
    await eventually(async () => (await textOf(failed.locator("#drawer-alert"))) === message, `drawer shows the ${status} message`);
    assert.equal(await textOf(failed.getByRole("heading", { level: 3 })), "Expense unavailable");
    assert.equal(await failed.locator(".loading-state").count(), 0, "no spinner after a failed load");
    await page.unroute(url);
    await closeDrawer(page);
  }

  // A session revoked elsewhere sends the CSV export back to the sign-in screen.
  const session = (await context.cookies(baseUrl)).find((cookie) => cookie.name === "cl_session");
  assert.ok(session, "the browser holds a session cookie");
  assert.equal((await api("POST", "/api/auth/logout", { token: session.value })).status, 204);
  await view.getByRole("button", { name: "Export CSV" }).click();
  await page.getByTestId("login-screen").waitFor({ state: "visible" });
  await page.getByRole("alert").filter({ hasText: "Your session has expired. Please sign in again." }).waitFor();
  assert.equal(await page.getByTestId("app-shell").isVisible(), false);
});

test("employee: a submitted expense offers withdraw only, never approve or reject", { timeout: TEST_TIMEOUT }, async () => {
  const alice = await apiToken("alice@example.test", "EmployeePass123!");
  await apiExpense(alice, { title: "Employee drawer actions", amountCents: 2_100 });
  const own = await browser.newContext({ viewport: { width: 1366, height: 900 }, reducedMotion: "reduce" });
  const target = await own.newPage();
  watch(target);
  try {
    await target.goto(baseUrl);
    await signInWithDemo(target, "Alice Chen", "alice@example.test", "EmployeePass123!");
    const view = await goTo(target, /^My Expenses/, "expenses-view");
    const panel = await openDrawer(view, "Employee drawer actions");
    assert.equal(await drawerStatus(panel), "Submitted");
    assert.deepEqual(
      (await panel.locator(".drawer-actions button").allTextContents()).map((text) => text.trim()),
      ["Withdraw to draft"],
    );
  } finally {
    await own.close();
  }
});

test("dashboard: department budget figures match the budget API", { timeout: TEST_TIMEOUT }, async () => {
  const alice = await apiToken("alice@example.test", "EmployeePass123!");
  await apiExpense(alice, { title: "Pending for budget figures", amountCents: 2_300 });
  const { budgets } = (await api("GET", "/api/budgets", { token: alice })).json;
  const engineering = budgets.find((budget: any) => budget.department === "Engineering");
  assert.ok(engineering.pendingCents > 0 && engineering.committedCents > 0, "precondition: committed and pending spend differ from zero");
  const usd = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
  const own = await browser.newContext({ viewport: { width: 1366, height: 900 }, reducedMotion: "reduce" });
  const target = await own.newPage();
  watch(target);
  try {
    await target.goto(baseUrl);
    await signInWithDemo(target, "Alice Chen", "alice@example.test", "EmployeePass123!");
    for (const budget of budgets) {
      const row = target.locator("#budget-bars .budget-row").filter({ hasText: budget.department });
      await row.waitFor();
      assert.equal(await textOf(row.locator(".budget-figures")), usd(budget.committedCents) + " committed of " + usd(budget.capCents));
      const meta = await textOf(row.locator(".budget-meta"));
      assert.ok(meta.includes("Pending " + usd(budget.pendingCents)), meta);
      assert.ok(meta.includes("Remaining " + usd(budget.remainingCents)), meta);
    }
  } finally {
    await own.close();
  }
});

// ---------------------------------------------------------------- mobile

test("mobile 390x844: hamburger drawer opens and closes, and no view overflows horizontally", { timeout: TEST_TIMEOUT }, async () => {
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, reducedMotion: "reduce" });
  const phone = await mobile.newPage();
  watch(phone);
  try {
    await phone.goto(baseUrl);
    await phone.getByTestId("login-screen").waitFor({ state: "visible" });
    await noHorizontalOverflow(phone, "sign-in screen");
    await signInWithDemo(phone, "Alice Chen", "alice@example.test", "EmployeePass123!");
    await phone.locator("#kpi-grid .kpi-card").first().waitFor();
    await noHorizontalOverflow(phone, "dashboard");

    const toggle = phone.getByRole("button", { name: "Open navigation" });
    const sidebar = phone.locator("#sidebar");
    const isOpen = async () => {
      const box = await sidebar.boundingBox();
      return box !== null && box.x >= 0 && box.x + box.width > 0;
    };
    const isClosed = async () => {
      const box = await sidebar.boundingBox();
      return box !== null && box.x + box.width <= 0;
    };
    assert.equal(await toggle.isVisible(), true);
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await eventually(isClosed, "sidebar starts off-canvas");

    await toggle.click();
    await eventually(isOpen, "hamburger opens the sidebar");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await phone.locator("#sidebar-backdrop").isVisible(), true);
    await phone.getByRole("button", { name: "Close navigation" }).click();
    await eventually(isClosed, "close button hides the sidebar");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");

    await toggle.click();
    await eventually(isOpen, "sidebar reopens");
    await phone.locator("#sidebar-backdrop").click({ position: { x: 370, y: 420 } });
    await eventually(isClosed, "backdrop click hides the sidebar");

    await toggle.click();
    await eventually(isOpen, "sidebar opens for navigation");
    await phone.getByRole("navigation", { name: "Workspace sections" }).getByRole("button", { name: /^My Expenses/ }).click();
    await phone.getByTestId("expenses-view").waitFor({ state: "visible" });
    await eventually(isClosed, "navigating closes the sidebar");
    await phone.getByTestId("expenses-view").locator("tbody tr").first().waitFor();
    await noHorizontalOverflow(phone, "expenses list");

    await phone.getByTestId("expenses-view").getByRole("button", { name: "E2E team lunch", exact: true }).click();
    await drawer(phone).waitFor({ state: "visible" });
    await eventually(async () => (await textOf(drawer(phone).getByRole("heading", { level: 3 }))) === "E2E team lunch", "drawer loads on mobile");
    const drawerBox = await drawer(phone).boundingBox();
    assert.ok(drawerBox && drawerBox.width <= 390 + 0.5, "the drawer fits the phone width");
    await noHorizontalOverflow(phone, "detail drawer");
    await closeDrawer(phone);

    await phone.getByTestId("expenses-view").getByRole("button", { name: "New expense" }).click();
    await phone.getByTestId("expense-modal").waitFor({ state: "visible" });
    const modalBox = await phone.getByTestId("expense-modal").boundingBox();
    assert.ok(modalBox && modalBox.x >= 0 && modalBox.x + modalBox.width <= 390 + 0.5, "the expense modal fits the phone width");
    await noHorizontalOverflow(phone, "expense modal");
    await phone.getByTestId("expense-modal").getByRole("button", { name: "Cancel" }).click();
  } finally {
    await mobile.close();
  }
});

// ---------------------------------------------------------------- documented behavior (docs/DESIGN.md)

const NOAH = ["Noah Bennett", "noah@example.test", "EngineeringPass123!"] as const;
const BOB = ["Bob Patel", "bob@example.test", "ManagerPass123!"] as const;
const CAROL = ["Carol Rivera", "carol@example.test", "FinancePass123!"] as const;
const ALICE = ["Alice Chen", "alice@example.test", "EmployeePass123!"] as const;
type Account = readonly [name: string, email: string, password: string];

/** Runs the steps in a browser session of their own, so no cookie or hash comes from another test. */
async function inOwnSession(
  steps: (target: Page) => Promise<void>,
  options: { width?: number; height?: number; motion?: boolean } = {},
): Promise<void> {
  const own = await browser.newContext({
    viewport: { width: options.width ?? 1366, height: options.height ?? 900 },
    reducedMotion: options.motion ? "no-preference" : "reduce",
  });
  try {
    const target = await own.newPage();
    watch(target);
    await steps(target);
  } finally {
    await own.close();
  }
}

/** Signs in through the form, for accounts without a row in the demo card. */
async function signInWithForm(target: Page, [name, email, password]: Account): Promise<void> {
  await target.getByTestId("login-screen").waitFor({ state: "visible" });
  await target.locator("#login-email").fill(email);
  await target.locator("#login-password").fill(password);
  await target.getByRole("button", { name: "Sign in", exact: true }).click();
  await target.getByTestId("app-shell").waitFor({ state: "visible" });
  assert.equal(await textOf(target.locator("#sidebar-user-name")), name);
}

const hashOf = (target: Page): Promise<string> => target.evaluate(() => window.location.hash);

/** Whether the middle of the element is what a user sees there, and not something drawn above it. */
async function isOnTop(locator: Locator): Promise<boolean> {
  return locator.evaluate((element) => {
    // Toasts let clicks through, so the hit test needs them to take part for a moment.
    (element as HTMLElement).style.pointerEvents = "auto";
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    (element as HTMLElement).style.pointerEvents = "";
    return hit !== null && element.contains(hit);
  });
}

/** WCAG contrast ratio of two opaque CSS colors. */
function contrast(first: string, second: string): number {
  const luminance = (color: string): number => {
    const channels = color.startsWith("#")
      ? [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16))
      : (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    const [r, g, b] = channels.map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

test("routing: an unknown or disallowed hash is reset to #/dashboard", { timeout: TEST_TIMEOUT }, async () => {
  for (const [account, disallowed] of [
    [ALICE, ["#/approvals", "#/finance", "#/nope"]],
    [CAROL, ["#/approvals", "#/nope"]],
    [NOAH, ["#/finance", "#/nope"]],
  ] as const) {
    await inOwnSession(async (target) => {
      await target.goto(baseUrl);
      await signInWithForm(target, account);
      assert.equal(await hashOf(target), "#/dashboard");
      for (const hash of disallowed) {
        for (const from of ["#/dashboard", "#/expenses"]) {
          await target.evaluate((value) => { window.location.hash = value; }, from);
          await target.getByTestId(from === "#/dashboard" ? "dashboard-view" : "expenses-view").waitFor({ state: "visible" });
          await target.evaluate((value) => { window.location.hash = value; }, hash);
          await eventually(async () => (await hashOf(target)) === "#/dashboard", `${account[0]}: ${hash} from ${from} becomes #/dashboard`);
          await target.getByTestId("dashboard-view").waitFor({ state: "visible" });
        }
      }
    });
  }
});

test("routing: a hash opened before sign-in is kept, and falls back to the dashboard", { timeout: TEST_TIMEOUT }, async () => {
  for (const [account, hash, view, expected] of [
    [ALICE, "#/expenses", "expenses-view", "#/expenses"],
    [NOAH, "#/approvals", "approval-queue-view", "#/approvals"],
    [CAROL, "#/finance", "finance-queue-view", "#/finance"],
    [ALICE, "#/finance", "dashboard-view", "#/dashboard"],
    [CAROL, "#/approvals", "dashboard-view", "#/dashboard"],
  ] as const) {
    await inOwnSession(async (target) => {
      await target.goto(`${baseUrl}/${hash}`);
      await target.getByTestId("login-screen").waitFor({ state: "visible" });
      assert.equal(await hashOf(target), hash, "the sign-in screen keeps the requested hash");
      await signInWithForm(target, account);
      await target.getByTestId(view).waitFor({ state: "visible" });
      assert.equal(await hashOf(target), expected, `${account[0]} opened ${hash}`);
      await signOut(target);
      assert.equal(await hashOf(target), "", "signing out removes the hash");
    });
  }
});

test("layout: KPI cards stack at 720 px, and the drawer fills a narrow screen", { timeout: TEST_TIMEOUT }, async () => {
  const kpiColumns = (target: Page): Promise<number> =>
    target.locator("#kpi-grid .kpi-card").evaluateAll((cards) => new Set(cards.map((card) => Math.round(card.getBoundingClientRect().x))).size);
  await apiExpense(await apiToken(ALICE[1], ALICE[2]), { title: "Drawer width check", amountCents: 1_800 }, false);
  await inOwnSession(async (target) => {
    await target.goto(baseUrl);
    await signInWithForm(target, ALICE);
    await target.locator("#kpi-grid .kpi-card").first().waitFor();
    for (const [width, columns] of [[1181, 4], [1180, 2], [721, 2], [720, 1], [521, 1], [390, 1]] as const) {
      await target.setViewportSize({ width, height: 844 });
      assert.equal(await kpiColumns(target), columns, `KPI columns at ${width} px`);
    }
    await target.goto(`${baseUrl}/#/expenses`);
    const view = target.getByTestId("expenses-view");
    for (const [width, expected] of [[390, 390], [539, 539], [540, 540], [1366, 540]] as const) {
      await target.setViewportSize({ width, height: 844 });
      await openDrawer(view, "Drawer width check");
      const box = await drawer(target).boundingBox();
      assert.ok(box);
      assert.equal(Math.round(box.width), expected, `drawer width at ${width} px`);
      assert.equal(Math.round(box.x + box.width), width, `drawer is flush right at ${width} px`);
      await closeDrawer(target);
    }
  });
});

test("forms: a client-side failure shows an alert, and every inline error is an alert", { timeout: TEST_TIMEOUT }, async () => {
  const bob = await apiToken(BOB[1], BOB[2]);
  await apiExpense(bob, { title: "Form alert check", amountCents: 1_900 });
  await inOwnSession(async (target) => {
    await target.goto(baseUrl);
    assert.equal(await target.locator(".field-error").count(), 14, "inline errors of the auth, expense, and reject forms");
    assert.equal(await target.locator('.field-error:not([role="alert"])').count(), 0);

    await signInWithForm(target, NOAH);
    const view = await goTo(target, /^Approval Queue/, "approval-queue-view");
    await target.evaluate(() => { window.location.hash = "#/expenses"; });
    await target.getByTestId("expenses-view").getByRole("button", { name: "New expense", exact: true }).click();
    const modal = target.getByTestId("expense-modal");
    const banner = modal.locator("#expense-form-error");
    assert.equal(await banner.isVisible(), false);
    await modal.getByRole("button", { name: "Save draft" }).click();
    assert.equal(await banner.isVisible(), true);
    assert.equal(await banner.getAttribute("role"), "alert");
    assert.equal(await textOf(banner), "Please correct the highlighted fields.");
    await target.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });

    await goTo(target, /^Approval Queue/, "approval-queue-view");
    await view.getByRole("button", { name: "Reject: Form alert check" }).click();
    const reject = target.locator("#reject-modal");
    await reject.getByRole("button", { name: "Reject expense" }).click();
    assert.equal(await textOf(reject.getByRole("alert").first()), "Please correct the highlighted fields.");
    assert.equal(await textOf(reject.locator("#err-reject-reason")), "Enter a reason of at least 10 characters.");
    await reject.getByRole("button", { name: "Cancel" }).click();

    const panel = await openDrawer(view, "Form alert check");
    const comment = panel.getByLabel("Add a comment");
    await panel.getByRole("button", { name: "Post comment" }).click();
    assert.equal(await textOf(panel.getByRole("alert")), "Write a comment before posting.");
    assert.equal(await comment.getAttribute("aria-invalid"), "true");
    await comment.fill("Looks fine");
    assert.equal(await comment.getAttribute("aria-invalid"), null);
  });
});

test("toasts: visible above an open dialog, and back on the page after it closes", { timeout: TEST_TIMEOUT }, async () => {
  const alice = await apiToken(ALICE[1], ALICE[2]);
  await apiExpense(alice, { title: "Toast above drawer", amountCents: 1_700 }, false);
  await inOwnSession(async (target) => {
    const host = (): Promise<string> => target.locator("#toast-region").evaluate((region) => region.parentElement?.id || region.parentElement?.tagName || "");
    await target.goto(baseUrl);
    await signInWithForm(target, ALICE);
    const view = await goTo(target, /^My Expenses/, "expenses-view");
    assert.equal(await host(), "BODY");
    const panel = await openDrawer(view, "Toast above drawer");
    assert.equal(await host(), "expense-drawer");

    const submitted = await expectToast(target, "Expense submitted", () => panel.getByRole("button", { name: "Submit for approval" }).click());
    await eventually(() => isOnTop(submitted), "the toast is drawn above the open drawer");
    const inViewport = await submitted.boundingBox();
    assert.ok(inViewport && inViewport.x >= 0 && inViewport.x + inViewport.width <= 1366 && inViewport.y + inViewport.height <= 900, "the toast is inside the window");
    await closeDrawer(target);
    await eventually(async () => (await host()) === "BODY", "the toast region returns to the page");
    assert.equal(await submitted.count(), 1, "closing the drawer keeps the toast");
    await eventually(() => isOnTop(submitted), "the toast is still visible on the page");

    // Two dialogs at once: the region follows the topmost one, also when Escape closes it.
    await openDrawer(view, "Toast above drawer");
    await expectToast(target, "Expense withdrawn", () => panel.getByRole("button", { name: "Withdraw to draft" }).click());
    await panel.getByRole("button", { name: "Delete draft" }).click();
    await target.locator("#confirm-modal").waitFor({ state: "visible" });
    assert.equal(await host(), "confirm-modal");
    await target.keyboard.press("Escape");
    await eventually(async () => (await host()) === "expense-drawer", "the region returns to the drawer below");
    await target.keyboard.press("Escape");
    await eventually(async () => (await host()) === "BODY", "the region returns to the page after Escape");

    // A toast raised right after its dialog closed appears on the page.
    await openDrawer(view, "Toast above drawer");
    await panel.getByRole("button", { name: "Delete draft" }).click();
    const deleted = await expectToast(target, "Draft deleted", () => target.locator("#confirm-ok-btn").click());
    assert.equal(await host(), "BODY");
    await eventually(() => isOnTop(deleted), "the toast is visible after the drawer closed");
  }, { motion: true });
});

test("visual rules: search icon, focus outline, contrast, control height, and audit labels", { timeout: TEST_TIMEOUT }, async () => {
  const [alice, noah] = [await apiToken(ALICE[1], ALICE[2]), await apiToken(NOAH[1], NOAH[2])];
  const escalated = await apiExpense(alice, { title: "Escalated label check", category: "travel", amountCents: 100_001 });
  assert.equal((await api("POST", `/api/expenses/${escalated.id}/approve`, { token: noah })).json.status, "pending_finance");
  await inOwnSession(async (target) => {
    await target.goto(baseUrl);
    await signInWithForm(target, CAROL);
    const tooSmall = (): Promise<string[]> =>
      target.locator("button:visible:not(.row-title)").evaluateAll((buttons) =>
        buttons
          .filter((button) => button.getBoundingClientRect().height < 34 || button.getBoundingClientRect().width < 34)
          .map((button) => `${button.textContent?.trim()} ${button.getBoundingClientRect().width}x${button.getBoundingClientRect().height}`));
    await target.locator("#nav-finance-badge").waitFor({ state: "visible" });
    assert.deepEqual(await tooSmall(), [], "dashboard buttons");

    const view = await goTo(target, /^All Expenses/, "expenses-view");
    const search = view.getByLabel("Search title or merchant");
    const icon = await view.locator(".filter-search svg").boundingBox();
    const input = await search.boundingBox();
    const textStart = await search.evaluate((element) => Number.parseFloat(getComputedStyle(element).paddingLeft));
    assert.ok(icon && input && input.x + textStart >= icon.x + icon.width + 4, "the placeholder starts after the search icon");
    assert.deepEqual(await tooSmall(), [], "expenses buttons");

    const colors = await target.evaluate(() => {
      const style = (selector: string, pseudo?: string) => getComputedStyle(document.querySelector(selector)!, pseudo);
      return {
        placeholder: [style("#filter-search", "::placeholder").color, style("#filter-search").backgroundColor],
        badge: [style("#nav-finance-badge").color, style("#nav-finance-badge").backgroundColor],
        label: style(".nav-label").color,
        sidebar: style("#sidebar").backgroundImage.match(/rgb\([^)]*\)/g) ?? [],
      };
    });
    assert.ok(contrast(colors.placeholder[0], colors.placeholder[1]) >= 4.5, `placeholder contrast ${colors.placeholder}`);
    assert.ok(contrast(colors.badge[0], colors.badge[1]) >= 4.5, `badge contrast ${colors.badge}`);
    assert.equal(colors.sidebar.length, 2, "the sidebar is a gradient of two colors");
    for (const stop of colors.sidebar) assert.ok(contrast(colors.label, stop) >= 4.5, `section label contrast on ${stop}`);

    await view.getByRole("button", { name: "New expense", exact: true }).click();
    const modal = target.getByTestId("expense-modal");
    for (const label of ["Title", "Amount (USD)", "Notes optional"]) {
      const field = modal.getByLabel(label, { exact: true });
      await field.focus();
      assert.deepEqual(
        await field.evaluate((element) => {
          const { outlineStyle, outlineWidth, outlineColor, outlineOffset } = getComputedStyle(element);
          return [outlineStyle, outlineWidth, outlineColor, outlineOffset];
        }),
        ["solid", "2px", "rgb(99, 102, 241)", "2px"],
        `focus outline of ${label}`,
      );
    }
    assert.deepEqual(await tooSmall(), [], "expense modal buttons");
    await modal.getByRole("button", { name: "Cancel" }).click();

    const panel = await openDrawer(view, "Escalated label check");
    assert.deepEqual(await tooSmall(), [], "drawer buttons");
    assert.equal(await panel.locator(".timeline-title strong").first().innerText(), "Escalated to Finance");
    await closeDrawer(target);
    await goTo(target, /^Finance Queue/, "finance-queue-view");
    assert.deepEqual(await tooSmall(), [], "Finance Queue buttons");
  });
});

test("managers: Noah decides on Bob's expense, Bob reopens it, and Carol cannot approve an own escalated expense", { timeout: TEST_TIMEOUT }, async () => {
  const [bob, carol, nadia] = [
    await apiToken(BOB[1], BOB[2]),
    await apiToken(CAROL[1], CAROL[2]),
    await apiToken("nadia@example.test", "OperationsPass123!"),
  ];
  await apiExpense(bob, { title: "Bob's own workshop", amountCents: 2_600 });
  await inOwnSession(async (target) => {
    await target.goto(baseUrl);
    await signInWithForm(target, NOAH);
    const queue = await goTo(target, /^Approval Queue/, "approval-queue-view");
    await queue.getByText("Approved by a department manager and awaiting final Finance approval").waitFor();
    await queue.getByRole("button", { name: "Reject: Bob's own workshop" }).click();
    await target.getByLabel("Reason for rejection").fill("The agenda is missing.");
    await expectToast(target, "Expense rejected", () => target.locator("#reject-submit").click());
  });
  await inOwnSession(async (target) => {
    await target.goto(baseUrl);
    await signInWithForm(target, BOB);
    const list = await goTo(target, /^Team Expenses/, "expenses-view");
    const panel = await openDrawer(list, "Bob's own workshop");
    assert.equal(await drawerStatus(panel), "Rejected");
    await expectToast(target, "Expense reopened", () => panel.getByRole("button", { name: "Reopen as draft" }).click());
    assert.equal(await drawerStatus(panel), "Draft");
  });

  const own = await apiExpense(carol, { title: "Carol's audit travel", category: "travel", amountCents: 120_000 });
  await inOwnSession(async (target) => {
    await target.goto(baseUrl);
    await signInWithForm(target, ["Nadia Haddad", "nadia@example.test", "OperationsPass123!"]);
    assert.equal(await textOf(target.locator("#sidebar-user-meta")), "Manager · Operations");
    const queue = await goTo(target, /^Approval Queue/, "approval-queue-view");
    await expectToast(target, "Escalated to Finance", () => queue.getByRole("button", { name: "Approve & escalate: Carol's audit travel" }).click());
  });
  assert.equal((await api("GET", `/api/expenses/${own.id}`, { token: nadia })).json.status, "pending_finance");
  await inOwnSession(async (target) => {
    await target.goto(baseUrl);
    await signInWithForm(target, CAROL);
    const queue = await goTo(target, /^Finance Queue/, "finance-queue-view");
    const row = rowsOf(queue.locator("#finance-pending-wrap"), "Carol's audit travel");
    assert.equal(await textOf(row.locator(".row-actions")), "You cannot approve your own expense");
    const panel = await openDrawer(queue, "Carol's audit travel");
    assert.equal(await panel.locator(".drawer-actions button").count(), 0);
    await panel.getByText("You cannot approve your own expense. Another Finance user must review it.").waitFor();
  });
});

test("counts: badges, cards, and queues cover more than 100 expenses", { timeout: TEST_TIMEOUT }, async () => {
  const [alice, noah, carol] = [await apiToken(ALICE[1], ALICE[2]), await apiToken(NOAH[1], NOAH[2]), await apiToken(CAROL[1], CAROL[2])];
  for (let index = 1; index <= 101; index += 1) {
    await apiExpense(alice, { title: `Volume submitted ${index}`, amountCents: 100 });
    const large = await apiExpense(alice, { title: `Volume escalated ${index}`, category: "travel", amountCents: 100_001 });
    assert.equal((await api("POST", `/api/expenses/${large.id}/approve`, { token: noah })).json.status, "pending_finance");
  }
  const total = async (token: string, status: string): Promise<number> => (await api("GET", `/api/expenses?status=${status}&limit=1`, { token })).json.total;
  const stat = (view: Locator, label: string): Locator => view.locator(".mini-stat").filter({ hasText: label }).locator(".mini-stat-value");
  const card = (target: Page, label: string): Locator => target.locator("#kpi-grid .kpi-card").filter({ hasText: label });

  await inOwnSession(async (target) => {
    const [submitted, pending] = [await total(noah, "submitted"), await total(noah, "pending_finance")];
    assert.ok(submitted > 100 && pending > 100, `precondition: ${submitted} submitted, ${pending} with Finance`);
    await target.goto(baseUrl);
    await signInWithForm(target, NOAH);
    await eventually(async () => (await textOf(target.locator("#nav-approvals-badge"))) === String(submitted), "the Approval Queue badge counts all");
    assert.equal(await textOf(card(target, "In review").locator(".kpi-value")), String(submitted + pending));
    assert.equal(await textOf(card(target, "In review").locator(".kpi-sub")), `${submitted} with manager · ${pending} with Finance`);
    assert.equal(await textOf(target.locator("#dashboard-queue .panel-sub")), `${submitted} submitted · ${pending} with Finance`);
    const queue = await goTo(target, /^Approval Queue/, "approval-queue-view");
    assert.equal(await textOf(stat(queue, "Waiting for your decision")), String(submitted));
    assert.equal(await textOf(stat(queue, "With Finance")), String(pending));
    assert.equal(await rowsOf(queue.locator("#approvals-table-wrap")).count(), submitted, "every submitted expense can be decided on");
  });
  await inOwnSession(async (target) => {
    const [pending, approved] = [await total(carol, "pending_finance"), await total(carol, "approved")];
    await target.goto(baseUrl);
    await signInWithForm(target, CAROL);
    await eventually(async () => (await textOf(target.locator("#nav-finance-badge"))) === String(pending + approved), "the Finance Queue badge counts all");
    assert.equal(await textOf(card(target, "Approved").locator(".kpi-value")), String(approved));
    const queue = await goTo(target, /^Finance Queue/, "finance-queue-view");
    assert.equal(await textOf(stat(queue, "Pending final approval")), String(pending));
    assert.equal(await rowsOf(queue.locator("#finance-pending-wrap")).count(), pending);
  });
});

// ---------------------------------------------------------------- console hygiene

test("no application console errors, no page errors, and only expected 4xx network logs", (t) => {
  assert.deepEqual(appErrors, [], "the application logged errors or threw");
  assert.ok(networkLogs.length > 0, "the suite exercised failing requests");
  for (const log of networkLogs) {
    t.diagnostic(`expected browser network log: ${log.status} ${new URL(log.url).pathname}`);
    assert.ok(log.status >= 400 && log.status < 500, `unexpected network status ${log.status} for ${log.url}`);
    assert.match(new URL(log.url).pathname, /^\/api\//, `network error outside the API: ${log.url}`);
  }
  assert.equal(serverStderr, "", "the server logged no request errors");
});
