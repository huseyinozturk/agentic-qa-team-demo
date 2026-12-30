import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../server.ts";

const FIXED_NOW = new Date("2026-12-21T12:00:00.000Z");
const TODAY = "2026-12-21";
const TOMORROW = "2026-12-22";
const DAYS_90_AGO = "2026-09-22";
const DAYS_91_AGO = "2026-09-21";

let currentNow = new Date(FIXED_NOW.getTime());
let dataDir = "";
let baseUrl = "";
let server: ReturnType<typeof createServer>;

interface ApiResponse {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}

interface Session {
  token: string;
  user: any;
  cookie: string;
  setCookie: string;
}

let alice: Session;
let bob: Session;
let carol: Session;
let dana: Session;

async function api(
  method: string,
  route: string,
  options: { body?: unknown; token?: string; cookie?: string } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = options.cookie;
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text, headers: response.headers };
}

function readCookie(response: ApiResponse): { cookie: string; setCookie: string } {
  const setCookie =
    typeof response.headers.getSetCookie === "function"
      ? (response.headers.getSetCookie()[0] ?? "")
      : (response.headers.get("set-cookie") ?? "");
  return { cookie: setCookie.split(";")[0] ?? "", setCookie };
}

async function login(email: string, password: string): Promise<Session> {
  const response = await api("POST", "/api/auth/login", { body: { email, password } });
  assert.equal(response.status, 200, `login failed for ${email}: ${response.text}`);
  const { cookie, setCookie } = readCookie(response);
  assert.ok(response.json.token, "login must return a token");
  assert.ok(cookie.startsWith("cl_session="), "login must set the session cookie");
  return { token: response.json.token, user: response.json.user, cookie, setCookie };
}

function expensePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Team lunch",
    merchant: "Green Bowl Kitchen",
    category: "meals",
    amountCents: 2500,
    currency: "USD",
    expenseDate: TODAY,
    receiptRef: null,
    notes: "",
    ...overrides,
  };
}

async function createExpense(
  token: string,
  overrides: Record<string, unknown> = {},
): Promise<ApiResponse> {
  return api("POST", "/api/expenses", { token, body: expensePayload(overrides) });
}

async function submitExpense(token: string, id: string): Promise<ApiResponse> {
  return api("POST", `/api/expenses/${id}/submit`, { token });
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clearledger-smoke-"));
  server = createServer({
    dataDir,
    sessionSecret: "smoke-test-session-secret",
    now: () => new Date(currentNow.getTime()),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("server boots on an ephemeral port, serves health and static UI", async () => {
  const health = await api("GET", "/api/health");
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, service: "clearledger" });

  const home = await api("GET", "/");
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type") ?? "", /text\/html/);
  assert.match(home.text, /ClearLedger/);
  assert.match(home.text, /app\.js/);

  const css = await api("GET", "/styles.css");
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") ?? "", /text\/css/);

  const js = await api("GET", "/app.js");
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type") ?? "", /javascript/);

  const missing = await api("GET", "/api/does-not-exist");
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, "NOT_FOUND");
});

test("authentication: register, duplicate email, login, cookie and Bearer sessions, logout", async () => {
  const register = await api("POST", "/api/auth/register", {
    body: {
      email: "dana@example.test",
      password: "EmployeePass123!",
      name: "Dana Okafor",
      department: "Engineering",
    },
  });
  assert.equal(register.status, 201, register.text);
  assert.equal(register.json.user.email, "dana@example.test");
  assert.equal(register.json.user.role, "employee");
  assert.equal(register.json.user.department, "Engineering");
  assert.equal("passwordHash" in register.json.user, false);
  assert.equal("passwordSalt" in register.json.user, false);
  const danaCookie = readCookie(register);
  dana = {
    token: register.json.token,
    user: register.json.user,
    cookie: danaCookie.cookie,
    setCookie: danaCookie.setCookie,
  };

  const duplicate = await api("POST", "/api/auth/register", {
    body: {
      email: "DANA@example.test",
      password: "EmployeePass123!",
      name: "Dana Duplicate",
      department: "Design",
    },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.error, "EMAIL_EXISTS");

  const shortPassword = await api("POST", "/api/auth/register", {
    body: { email: "short@example.test", password: "short", name: "Short Pass", department: "Design" },
  });
  assert.equal(shortPassword.status, 400);
  assert.equal(shortPassword.json.error, "VALIDATION_ERROR");

  const badDepartment = await api("POST", "/api/auth/register", {
    body: { email: "nodept@example.test", password: "LongEnoughPass1!", name: "No Dept", department: "Legal" },
  });
  assert.equal(badDepartment.status, 400);
  assert.equal(badDepartment.json.error, "VALIDATION_ERROR");

  const wrongPassword = await api("POST", "/api/auth/login", {
    body: { email: "alice@example.test", password: "WrongPassword123!" },
  });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongPassword.json.error, "INVALID_CREDENTIALS");

  const unknownEmail = await api("POST", "/api/auth/login", {
    body: { email: "nobody@example.test", password: "WhateverPass123!" },
  });
  assert.equal(unknownEmail.status, 401);
  assert.equal(unknownEmail.json.error, "INVALID_CREDENTIALS");

  alice = await login("alice@example.test", "EmployeePass123!");
  assert.equal(alice.user.role, "employee");
  assert.match(alice.user.email, /@example\.test$/);
  assert.match(alice.setCookie, /HttpOnly/);
  assert.match(alice.setCookie, /SameSite=Lax/);
  assert.match(alice.setCookie, /Path=\//);

  bob = await login("bob@example.test", "ManagerPass123!");
  assert.equal(bob.user.role, "manager");
  assert.equal(bob.user.department, "Engineering");

  carol = await login("carol@example.test", "FinancePass123!");
  assert.equal(carol.user.role, "finance");

  const meByCookie = await api("GET", "/api/auth/me", { cookie: alice.cookie });
  assert.equal(meByCookie.status, 200);
  assert.equal(meByCookie.json.user.email, "alice@example.test");

  const meByBearer = await api("GET", "/api/auth/me", { token: alice.token });
  assert.equal(meByBearer.status, 200);
  assert.equal(meByBearer.json.user.email, "alice@example.test");

  const meAnonymous = await api("GET", "/api/auth/me");
  assert.equal(meAnonymous.status, 401);
  assert.equal(meAnonymous.json.error, "UNAUTHENTICATED");

  const meTampered = await api("GET", "/api/auth/me", { token: `${alice.token}x` });
  assert.equal(meTampered.status, 401);

  // Logout clears the cookie and revokes the presented token.
  const logout = await api("POST", "/api/auth/logout", { cookie: dana.cookie, token: dana.token });
  assert.equal(logout.status, 204);
  const cleared = readCookie(logout);
  assert.match(cleared.setCookie, /Max-Age=0/);
  const meAfterLogout = await api("GET", "/api/auth/me", { token: dana.token });
  assert.equal(meAfterLogout.status, 401);

  dana = await login("dana@example.test", "EmployeePass123!");
});

test("RBAC: visibility scoping, self-approval block, finance-only reimburse and CSV", async () => {
  const created = await createExpense(alice.token, { title: "Alice draft for RBAC" });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.status, "draft");
  assert.equal(created.json.ownerId, alice.user.id);
  assert.equal(created.json.department, "Engineering");
  assert.equal(created.json.currency, "USD");
  const aliceExpenseId = created.json.id;

  // Another employee cannot read, edit, or delete Alice's expense.
  const danaRead = await api("GET", `/api/expenses/${aliceExpenseId}`, { token: dana.token });
  assert.equal(danaRead.status, 403);
  assert.equal(danaRead.json.error, "FORBIDDEN");

  const danaPatch = await api("PATCH", `/api/expenses/${aliceExpenseId}`, {
    token: dana.token,
    body: { title: "Hijacked title" },
  });
  assert.equal(danaPatch.status, 403);

  const danaDelete = await api("DELETE", `/api/expenses/${aliceExpenseId}`, { token: dana.token });
  assert.equal(danaDelete.status, 403);

  const danaList = await api("GET", "/api/expenses?limit=100", { token: dana.token });
  assert.equal(danaList.status, 200);
  assert.equal(
    danaList.json.items.every((expense: any) => expense.ownerId === dana.user.id),
    true,
    "employee must only see their own expenses",
  );
  assert.equal(
    danaList.json.items.some((expense: any) => expense.id === aliceExpenseId),
    false,
  );

  // Manager sees own + same department, not other departments.
  const bobDetail = await api("GET", `/api/expenses/${aliceExpenseId}`, { token: bob.token });
  assert.equal(bobDetail.status, 200);
  assert.equal(bobDetail.json.id, aliceExpenseId);

  const bobList = await api("GET", "/api/expenses?limit=100", { token: bob.token });
  assert.equal(bobList.status, 200);
  assert.equal(
    bobList.json.items.every((expense: any) => expense.department === "Engineering"),
    true,
  );
  assert.equal(bobList.json.items.some((expense: any) => expense.ownerId === carol.user.id), false);

  // Finance sees everything.
  const carolDetail = await api("GET", `/api/expenses/${aliceExpenseId}`, { token: carol.token });
  assert.equal(carolDetail.status, 200);
  const carolList = await api("GET", "/api/expenses?limit=100", { token: carol.token });
  assert.equal(carolList.status, 200);
  assert.equal(carolList.json.items.some((expense: any) => expense.ownerId === carol.user.id), true);
  assert.equal(carolList.json.items.some((expense: any) => expense.ownerId === alice.user.id), true);

  // Manager of another department is blocked.
  const designRegister = await api("POST", "/api/auth/register", {
    body: {
      email: "designer@example.test",
      password: "DesignPass123!",
      name: "Devon Brooks",
      department: "Design",
    },
  });
  assert.equal(designRegister.status, 201);
  const designToken = designRegister.json.token;
  const designDraft = await createExpense(designToken, {
    title: "Design tool subscription",
    merchant: "PixelCraft Software",
    category: "software",
    amountCents: 4900,
  });
  assert.equal(designDraft.status, 201);
  assert.equal(designDraft.json.department, "Design");
  const bobDesignRead = await api("GET", `/api/expenses/${designDraft.json.id}`, { token: bob.token });
  assert.equal(bobDesignRead.status, 403);
  const carolDesignRead = await api("GET", `/api/expenses/${designDraft.json.id}`, { token: carol.token });
  assert.equal(carolDesignRead.status, 200);

  // Manager cannot approve or reject their own submitted expense.
  const bobOwn = await createExpense(bob.token, {
    title: "Retro whiteboard markers",
    merchant: "Paper & Post Co.",
    category: "office",
    amountCents: 2000,
    receiptRef: "RCPT-SELF",
  });
  assert.equal(bobOwn.status, 201);
  const bobSubmit = await submitExpense(bob.token, bobOwn.json.id);
  assert.equal(bobSubmit.status, 200);
  assert.equal(bobSubmit.json.status, "submitted");

  const selfApprove = await api("POST", `/api/expenses/${bobOwn.json.id}/approve`, { token: bob.token });
  assert.equal(selfApprove.status, 403);
  assert.equal(selfApprove.json.error, "SELF_APPROVAL_FORBIDDEN");
  const stillSubmitted = await api("GET", `/api/expenses/${bobOwn.json.id}`, { token: bob.token });
  assert.equal(stillSubmitted.json.status, "submitted");

  const selfReject = await api("POST", `/api/expenses/${bobOwn.json.id}/reject`, {
    token: bob.token,
    body: { reason: "Trying to reject my own expense" },
  });
  assert.equal(selfReject.status, 403);
  assert.equal(selfReject.json.error, "FORBIDDEN");

  // Non-finance users cannot reimburse approved expenses.
  const approvedList = await api("GET", "/api/expenses?status=approved&limit=100", { token: carol.token });
  assert.equal(approvedList.status, 200);
  const seededApproved = approvedList.json.items.find((expense: any) => expense.title === "Ergonomic keyboard");
  assert.ok(seededApproved, "seeded approved expense should exist");

  const bobReimburse = await api("POST", `/api/expenses/${seededApproved.id}/reimburse`, { token: bob.token });
  assert.equal(bobReimburse.status, 403);
  assert.equal(bobReimburse.json.error, "FORBIDDEN");
  const aliceReimburse = await api("POST", `/api/expenses/${seededApproved.id}/reimburse`, { token: alice.token });
  assert.equal(aliceReimburse.status, 403);

  // CSV export is finance-only.
  const csvAnonymous = await api("GET", "/api/expenses/export.csv");
  assert.equal(csvAnonymous.status, 401);
  const csvEmployee = await api("GET", "/api/expenses/export.csv", { token: alice.token });
  assert.equal(csvEmployee.status, 403);
  assert.equal(csvEmployee.json.error, "FORBIDDEN");
  const csvManager = await api("GET", "/api/expenses/export.csv", { token: bob.token });
  assert.equal(csvManager.status, 403);
  const csvFinance = await api("GET", "/api/expenses/export.csv", { token: carol.token });
  assert.equal(csvFinance.status, 200);
  assert.match(csvFinance.headers.get("content-type") ?? "", /text\/csv/);
  assert.equal(
    csvFinance.text.split("\r\n")[0],
    "id,title,merchant,category,department,amount_usd,expense_date,status,owner_email,reimbursement_ref",
  );
});

test("amount bounds, category caps, receipt threshold, and dual-approval threshold", async () => {
  for (const badAmount of [0, -100, 12.5, 1_000_001, "2500", null]) {
    const response = await createExpense(alice.token, {
      title: `Bad amount ${String(badAmount)}`,
      amountCents: badAmount,
    });
    assert.equal(response.status, 400, `amount ${String(badAmount)} should fail`);
    assert.equal(response.json.error, "INVALID_AMOUNT");
  }

  // $49.99 submits without a receipt.
  const belowThreshold = await createExpense(alice.token, {
    title: "Coffee beans for the pantry",
    amountCents: 4999,
    receiptRef: null,
  });
  assert.equal(belowThreshold.status, 201, belowThreshold.text);
  assert.equal(belowThreshold.json.receiptRef, null);
  const submitBelow = await submitExpense(alice.token, belowThreshold.json.id);
  assert.equal(submitBelow.status, 200, submitBelow.text);
  assert.equal(submitBelow.json.status, "submitted");

  // $50.00 can be saved as a draft without a receipt, but submit requires one.
  const atThreshold = await createExpense(alice.token, {
    title: "Team breakfast catering",
    amountCents: 5000,
    receiptRef: null,
  });
  assert.equal(atThreshold.status, 201, atThreshold.text);
  const submitNoReceipt = await submitExpense(alice.token, atThreshold.json.id);
  assert.equal(submitNoReceipt.status, 400);
  assert.equal(submitNoReceipt.json.error, "RECEIPT_REQUIRED");

  const attachReceipt = await api("PATCH", `/api/expenses/${atThreshold.json.id}`, {
    token: alice.token,
    body: { receiptRef: "RCPT-5000" },
  });
  assert.equal(attachReceipt.status, 200, attachReceipt.text);
  const submitWithReceipt = await submitExpense(alice.token, atThreshold.json.id);
  assert.equal(submitWithReceipt.status, 200, submitWithReceipt.text);
  assert.equal(submitWithReceipt.json.status, "submitted");

  // Meals cap: $75.00 allowed, $75.01 rejected.
  const mealsAtCap = await createExpense(alice.token, {
    title: "Client lunch platter",
    amountCents: 7500,
    receiptRef: "RCPT-7500",
  });
  assert.equal(mealsAtCap.status, 201, mealsAtCap.text);
  const submitMealsAtCap = await submitExpense(alice.token, mealsAtCap.json.id);
  assert.equal(submitMealsAtCap.status, 200, submitMealsAtCap.text);

  const mealsOverCap = await createExpense(alice.token, {
    title: "Client lunch platter plus dessert",
    amountCents: 7501,
    receiptRef: "RCPT-7501",
  });
  assert.equal(mealsOverCap.status, 400);
  assert.equal(mealsOverCap.json.error, "CATEGORY_CAP_EXCEEDED");
  assert.equal(mealsOverCap.json.details.capCents, 7500);

  // Remaining category caps.
  const capChecks: Array<[string, number]> = [
    ["software", 50001],
    ["office", 30001],
    ["other", 100001],
    ["travel", 250001],
  ];
  for (const [category, amountCents] of capChecks) {
    const response = await createExpense(alice.token, {
      title: `${category} over cap`,
      category,
      amountCents,
      receiptRef: `RCPT-${category}`,
    });
    assert.equal(response.status, 400, `${category} over cap should fail`);
    assert.equal(response.json.error, "CATEGORY_CAP_EXCEEDED");
  }

  // Category cap and validation are also enforced on PATCH.
  const patchCapDraft = await createExpense(alice.token, {
    title: "Lunch order to adjust",
    amountCents: 7000,
  });
  assert.equal(patchCapDraft.status, 201);
  const patchOverCap = await api("PATCH", `/api/expenses/${patchCapDraft.json.id}`, {
    token: alice.token,
    body: { amountCents: 7501 },
  });
  assert.equal(patchOverCap.status, 400);
  assert.equal(patchOverCap.json.error, "CATEGORY_CAP_EXCEEDED");

  const patchToSoftware = await api("PATCH", `/api/expenses/${patchCapDraft.json.id}`, {
    token: alice.token,
    body: { category: "software", amountCents: 50000 },
  });
  assert.equal(patchToSoftware.status, 200, patchToSoftware.text);
  assert.equal(patchToSoftware.json.category, "software");

  // $1,000.00 is approved directly by a manager (no Finance step).
  const thousand = await createExpense(alice.token, {
    title: "Annual compliance training",
    merchant: "SkillForge Academy",
    category: "other",
    amountCents: 100000,
    receiptRef: "RCPT-1000",
  });
  assert.equal(thousand.status, 201, thousand.text);
  const submitThousand = await submitExpense(alice.token, thousand.json.id);
  assert.equal(submitThousand.status, 200);

  const financeTriesSubmitted = await api("POST", `/api/expenses/${thousand.json.id}/approve`, {
    token: carol.token,
  });
  assert.equal(financeTriesSubmitted.status, 403);
  const employeeTriesApprove = await api("POST", `/api/expenses/${thousand.json.id}/approve`, {
    token: dana.token,
  });
  assert.equal(employeeTriesApprove.status, 403);

  const managerApprovesThousand = await api("POST", `/api/expenses/${thousand.json.id}/approve`, {
    token: bob.token,
  });
  assert.equal(managerApprovesThousand.status, 200, managerApprovesThousand.text);
  assert.equal(managerApprovesThousand.json.status, "approved");
  assert.equal(
    managerApprovesThousand.json.auditLog.at(-1).action,
    "approved",
  );

  // $1,000.01 escalates to Finance, then Finance gives final approval.
  const thousandOne = await createExpense(alice.token, {
    title: "Regional conference travel",
    merchant: "Metro Rail & Hotel",
    category: "travel",
    amountCents: 100001,
    receiptRef: "RCPT-100001",
  });
  assert.equal(thousandOne.status, 201, thousandOne.text);
  const submitThousandOne = await submitExpense(alice.token, thousandOne.json.id);
  assert.equal(submitThousandOne.status, 200);

  const managerEscalates = await api("POST", `/api/expenses/${thousandOne.json.id}/approve`, {
    token: bob.token,
  });
  assert.equal(managerEscalates.status, 200, managerEscalates.text);
  assert.equal(managerEscalates.json.status, "pending_finance");
  assert.equal(managerEscalates.json.auditLog.at(-1).action, "escalated");

  const managerAgain = await api("POST", `/api/expenses/${thousandOne.json.id}/approve`, {
    token: bob.token,
  });
  assert.equal(managerAgain.status, 403);
  assert.equal(managerAgain.json.error, "FORBIDDEN");

  const financeFinal = await api("POST", `/api/expenses/${thousandOne.json.id}/approve`, {
    token: carol.token,
  });
  assert.equal(financeFinal.status, 200, financeFinal.text);
  assert.equal(financeFinal.json.status, "approved");
  assert.equal(financeFinal.json.auditLog.at(-1).action, "approved");
  assert.notEqual(financeFinal.json.auditLog.at(-1).actorId, alice.user.id);
});

test("date window: tomorrow blocked, 90 days ago allowed, 91 days ago blocked", async () => {
  const future = await createExpense(alice.token, {
    title: "Tomorrow expense",
    expenseDate: TOMORROW,
  });
  assert.equal(future.status, 400);
  assert.equal(future.json.error, "FUTURE_DATE_NOT_ALLOWED");

  const tooOld = await createExpense(alice.token, {
    title: "Ancient expense",
    expenseDate: DAYS_91_AGO,
  });
  assert.equal(tooOld.status, 400);
  assert.equal(tooOld.json.error, "EXPENSE_TOO_OLD");

  const atWindowEdge = await createExpense(alice.token, {
    title: "Receipt from 90 days ago",
    expenseDate: DAYS_90_AGO,
    receiptRef: "RCPT-90",
  });
  assert.equal(atWindowEdge.status, 201, atWindowEdge.text);
  assert.equal(atWindowEdge.json.expenseDate, DAYS_90_AGO);
  const submitEdge = await submitExpense(alice.token, atWindowEdge.json.id);
  assert.equal(submitEdge.status, 200, submitEdge.text);
  assert.equal(submitEdge.json.status, "submitted");

  const invalidCalendar = await createExpense(alice.token, {
    title: "Impossible date",
    expenseDate: "2026-02-30",
  });
  assert.equal(invalidCalendar.status, 400);
  assert.equal(invalidCalendar.json.error, "INVALID_DATE");

  const invalidFormat = await createExpense(alice.token, {
    title: "Bad date format",
    expenseDate: "12/21/2026",
  });
  assert.equal(invalidFormat.status, 400);
  assert.equal(invalidFormat.json.error, "INVALID_DATE");

  const draft = await createExpense(alice.token, { title: "Date edit draft" });
  assert.equal(draft.status, 201);
  const patchFuture = await api("PATCH", `/api/expenses/${draft.json.id}`, {
    token: alice.token,
    body: { expenseDate: TOMORROW },
  });
  assert.equal(patchFuture.status, 400);
  assert.equal(patchFuture.json.error, "FUTURE_DATE_NOT_ALLOWED");
  const patchOld = await api("PATCH", `/api/expenses/${draft.json.id}`, {
    token: alice.token,
    body: { expenseDate: DAYS_91_AGO },
  });
  assert.equal(patchOld.status, 400);
  assert.equal(patchOld.json.error, "EXPENSE_TOO_OLD");

  // Submit re-validates the date window when time has passed.
  const agingDraft = await createExpense(alice.token, {
    title: "Draft that ages out",
    expenseDate: TODAY,
    amountCents: 1500,
  });
  assert.equal(agingDraft.status, 201);
  currentNow = new Date(FIXED_NOW.getTime() + 91 * 24 * 3_600_000);
  // Sessions last 7 days, so sign in again at the later clock before submitting.
  const futureAlice = await login("alice@example.test", "EmployeePass123!");
  const submitAged = await submitExpense(futureAlice.token, agingDraft.json.id);
  assert.equal(submitAged.status, 400);
  assert.equal(submitAged.json.error, "EXPENSE_TOO_OLD");
  currentNow = new Date(FIXED_NOW.getTime());
  const submitRestored = await submitExpense(alice.token, agingDraft.json.id);
  assert.equal(submitRestored.status, 200, submitRestored.text);
  assert.equal(submitRestored.json.status, "submitted");
});

test("state transitions: withdraw, reject, reopen, edit, resubmit, reimburse, comments, audit trail", async () => {
  const created = await createExpense(alice.token, {
    title: "Client dinner",
    merchant: "Harbor Grill",
    amountCents: 6000,
    receiptRef: "RCPT-DINNER",
  });
  assert.equal(created.status, 201, created.text);
  const id = created.json.id;

  const edited = await api("PATCH", `/api/expenses/${id}`, {
    token: alice.token,
    body: { title: "Client dinner with Acme Studio" },
  });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.title, "Client dinner with Acme Studio");
  assert.equal(edited.json.auditLog.at(-1).action, "updated");

  const submitted = await submitExpense(alice.token, id);
  assert.equal(submitted.status, 200);
  assert.equal(submitted.json.status, "submitted");

  const patchSubmitted = await api("PATCH", `/api/expenses/${id}`, {
    token: alice.token,
    body: { title: "Should not change" },
  });
  assert.equal(patchSubmitted.status, 409);
  assert.equal(patchSubmitted.json.error, "INVALID_STATE");

  const deleteSubmitted = await api("DELETE", `/api/expenses/${id}`, { token: alice.token });
  assert.equal(deleteSubmitted.status, 409);
  assert.equal(deleteSubmitted.json.error, "INVALID_STATE");

  const withdrawn = await api("POST", `/api/expenses/${id}/withdraw`, { token: alice.token });
  assert.equal(withdrawn.status, 200, withdrawn.text);
  assert.equal(withdrawn.json.status, "draft");
  assert.equal(withdrawn.json.auditLog.at(-1).action, "withdrawn");

  const noteEdit = await api("PATCH", `/api/expenses/${id}`, {
    token: alice.token,
    body: { notes: "Updated after feedback." },
  });
  assert.equal(noteEdit.status, 200);
  assert.equal(noteEdit.json.notes, "Updated after feedback.");

  const resubmitted = await submitExpense(alice.token, id);
  assert.equal(resubmitted.status, 200);
  assert.equal(resubmitted.json.status, "submitted");

  const shortReason = await api("POST", `/api/expenses/${id}/reject`, {
    token: bob.token,
    body: { reason: "Too short" },
  });
  assert.equal(shortReason.status, 400);
  assert.equal(shortReason.json.error, "REJECTION_REASON_TOO_SHORT");

  const emptyReason = await api("POST", `/api/expenses/${id}/reject`, {
    token: bob.token,
    body: {},
  });
  assert.equal(emptyReason.status, 400);
  assert.equal(emptyReason.json.error, "REJECTION_REASON_TOO_SHORT");

  const rejected = await api("POST", `/api/expenses/${id}/reject`, {
    token: bob.token,
    body: { reason: "Missing itemized receipt" },
  });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.json.status, "rejected");
  assert.equal(rejected.json.rejectionReason, "Missing itemized receipt");
  assert.equal(rejected.json.auditLog.at(-1).action, "rejected");

  const patchRejected = await api("PATCH", `/api/expenses/${id}`, {
    token: alice.token,
    body: { title: "Cannot edit rejected directly" },
  });
  assert.equal(patchRejected.status, 409);
  assert.equal(patchRejected.json.error, "INVALID_STATE");

  const reopened = await api("POST", `/api/expenses/${id}/reopen`, { token: alice.token });
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(reopened.json.status, "draft");
  assert.equal(reopened.json.rejectionReason, null);
  assert.equal(reopened.json.auditLog.at(-1).action, "reopened");

  const revised = await api("PATCH", `/api/expenses/${id}`, {
    token: alice.token,
    body: { title: "Client dinner with Acme Studio (revised)", amountCents: 6200 },
  });
  assert.equal(revised.status, 200, revised.text);
  assert.equal(revised.json.amountCents, 6200);

  const submitAgain = await submitExpense(alice.token, id);
  assert.equal(submitAgain.status, 200);
  assert.equal(submitAgain.json.status, "submitted");

  const approved = await api("POST", `/api/expenses/${id}/approve`, { token: bob.token });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.status, "approved");

  const bobReimburse = await api("POST", `/api/expenses/${id}/reimburse`, { token: bob.token });
  assert.equal(bobReimburse.status, 403);
  assert.equal(bobReimburse.json.error, "FORBIDDEN");

  const reimbursed = await api("POST", `/api/expenses/${id}/reimburse`, { token: carol.token });
  assert.equal(reimbursed.status, 200, reimbursed.text);
  assert.equal(reimbursed.json.status, "reimbursed");
  assert.equal(reimbursed.json.reimbursedAt, FIXED_NOW.toISOString());
  assert.equal(reimbursed.json.reimbursementRef, `REIMB-${id}`);
  assert.equal(reimbursed.json.auditLog.at(-1).action, "reimbursed");

  const reimburseAgain = await api("POST", `/api/expenses/${id}/reimburse`, { token: carol.token });
  assert.equal(reimburseAgain.status, 409);
  assert.equal(reimburseAgain.json.error, "INVALID_STATE");

  // Comments are available to anyone with read access and recorded in the audit log.
  const bobComment = await api("POST", `/api/expenses/${id}/comments`, {
    token: bob.token,
    body: { body: "Approved for the client engagement." },
  });
  assert.equal(bobComment.status, 201, bobComment.text);
  assert.equal(bobComment.json.comment.authorName, "Bob Patel");

  const aliceComment = await api("POST", `/api/expenses/${id}/comments`, {
    token: alice.token,
    body: { body: "Thanks Bob, receipt attached." },
  });
  assert.equal(aliceComment.status, 201);

  const carolComment = await api("POST", `/api/expenses/${id}/comments`, {
    token: carol.token,
    body: { body: "Reimbursement sent to payroll." },
  });
  assert.equal(carolComment.status, 201);

  const danaComment = await api("POST", `/api/expenses/${id}/comments`, {
    token: dana.token,
    body: { body: "I should not be able to comment here." },
  });
  assert.equal(danaComment.status, 403);
  assert.equal(danaComment.json.error, "FORBIDDEN");

  const emptyComment = await api("POST", `/api/expenses/${id}/comments`, {
    token: alice.token,
    body: { body: "   " },
  });
  assert.equal(emptyComment.status, 400);
  assert.equal(emptyComment.json.error, "VALIDATION_ERROR");

  const detail = await api("GET", `/api/expenses/${id}`, { token: alice.token });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.comments.length, 3);
  assert.equal(detail.json.comments[0].body, "Approved for the client engagement.");
  const actions = detail.json.auditLog.map((entry: any) => entry.action);
  for (const expectedAction of [
    "created",
    "updated",
    "submitted",
    "withdrawn",
    "rejected",
    "reopened",
    "approved",
    "reimbursed",
    "commented",
  ]) {
    assert.ok(actions.includes(expectedAction), `audit log should include ${expectedAction}`);
  }
  assert.equal(
    detail.json.auditLog.every((entry: any) => entry.id && entry.at && entry.actorName && entry.detail),
    true,
  );

  // Draft deletion: owner succeeds, non-owner is forbidden.
  const disposable = await createExpense(alice.token, { title: "Disposable draft", amountCents: 1200 });
  assert.equal(disposable.status, 201);
  const danaDeleteDraft = await api("DELETE", `/api/expenses/${disposable.json.id}`, { token: dana.token });
  assert.equal(danaDeleteDraft.status, 403);
  const deleted = await api("DELETE", `/api/expenses/${disposable.json.id}`, { token: alice.token });
  assert.equal(deleted.status, 204);
  const gone = await api("GET", `/api/expenses/${disposable.json.id}`, { token: alice.token });
  assert.equal(gone.status, 404);
  assert.equal(gone.json.error, "NOT_FOUND");
});

test("CSV escaping, filtering, pagination, and budget summaries", async () => {
  // An approved expense with commas and quotes exercises RFC-4180 escaping.
  const tricky = await createExpense(alice.token, {
    title: 'Lunch, "client" review',
    merchant: 'Cafe "Ola", Downtown',
    category: "meals",
    amountCents: 3000,
    receiptRef: null,
  });
  assert.equal(tricky.status, 201, tricky.text);
  const trickySubmit = await submitExpense(alice.token, tricky.json.id);
  assert.equal(trickySubmit.status, 200);
  const trickyApprove = await api("POST", `/api/expenses/${tricky.json.id}/approve`, { token: bob.token });
  assert.equal(trickyApprove.status, 200, trickyApprove.text);

  const csv = await api("GET", "/api/expenses/export.csv", { token: carol.token });
  assert.equal(csv.status, 200);
  assert.match(csv.text, /\r\n/);
  assert.ok(csv.text.includes('"Lunch, ""client"" review"'));
  assert.ok(csv.text.includes('"Cafe ""Ola"", Downtown"'));
  assert.ok(csv.text.includes("REIMB-exp_"));
  assert.ok(csv.text.includes("alice@example.test"));
  const csvLines = csv.text.trimEnd().split("\r\n");
  assert.ok(csvLines.length >= 4, "header plus approved and reimbursed rows");
  const seededKeyboardRow = csvLines.find((line) => line.includes("Ergonomic keyboard"));
  assert.ok(seededKeyboardRow, "approved expense should appear in the export");
  assert.match(seededKeyboardRow, /,189\.00,2026-12-\d{2},approved,alice@example\.test,$/);

  const csvEmptyMonth = await api("GET", "/api/expenses/export.csv?month=2020-01", { token: carol.token });
  assert.equal(csvEmptyMonth.status, 200);
  assert.equal(csvEmptyMonth.text.trimEnd(), csvLines[0]);
  const csvBadMonth = await api("GET", "/api/expenses/export.csv?month=2026-13", { token: carol.token });
  assert.equal(csvBadMonth.status, 400);
  assert.equal(csvBadMonth.json.error, "INVALID_MONTH");

  // Search and filters.
  const keyboardSearch = await api("GET", "/api/expenses?search=KEYBOARD", { token: carol.token });
  assert.equal(keyboardSearch.status, 200);
  assert.equal(keyboardSearch.json.total, 1);
  assert.equal(keyboardSearch.json.items[0].title, "Ergonomic keyboard");

  const merchantSearch = await api("GET", "/api/expenses?search=green%20bowl", { token: carol.token });
  assert.equal(merchantSearch.status, 200);
  assert.ok(merchantSearch.json.items.some((expense: any) => expense.merchant === "Green Bowl Kitchen"));

  const officeApproved = await api("GET", "/api/expenses?category=office&status=approved&limit=100", {
    token: carol.token,
  });
  assert.equal(officeApproved.status, 200);
  assert.ok(officeApproved.json.items.length >= 1);
  assert.equal(
    officeApproved.json.items.every((expense: any) => expense.category === "office" && expense.status === "approved"),
    true,
  );

  const engineeringOnly = await api("GET", "/api/expenses?department=Engineering&limit=100", {
    token: carol.token,
  });
  assert.equal(engineeringOnly.status, 200);
  assert.equal(
    engineeringOnly.json.items.every((expense: any) => expense.department === "Engineering"),
    true,
  );

  const exactAmount = await api(
    "GET",
    "/api/expenses?minAmountCents=100000&maxAmountCents=100000&limit=100",
    { token: carol.token },
  );
  assert.equal(exactAmount.status, 200);
  assert.ok(exactAmount.json.items.some((expense: any) => expense.title === "Annual compliance training"));
  assert.equal(
    exactAmount.json.items.every((expense: any) => expense.amountCents === 100000),
    true,
  );

  const employeeReimbursed = await api("GET", "/api/expenses?status=reimbursed&limit=100", {
    token: alice.token,
  });
  assert.equal(employeeReimbursed.status, 200);
  assert.ok(employeeReimbursed.json.total >= 2);
  assert.equal(
    employeeReimbursed.json.items.every(
      (expense: any) => expense.ownerId === alice.user.id && expense.status === "reimbursed",
    ),
    true,
  );

  // Pagination.
  const allFinance = await api("GET", "/api/expenses?limit=100", { token: carol.token });
  assert.equal(allFinance.status, 200);
  const totalCount = allFinance.json.total;

  const defaults = await api("GET", "/api/expenses", { token: carol.token });
  assert.equal(defaults.status, 200);
  assert.equal(defaults.json.page, 1);
  assert.equal(defaults.json.limit, 20);
  assert.equal(defaults.json.total, totalCount);
  assert.equal(defaults.json.items.length, Math.min(20, totalCount));

  const page1 = await api("GET", "/api/expenses?limit=2&page=1", { token: carol.token });
  const page2 = await api("GET", "/api/expenses?limit=2&page=2", { token: carol.token });
  assert.equal(page1.status, 200);
  assert.equal(page2.status, 200);
  assert.equal(page1.json.items.length, 2);
  assert.equal(page2.json.items.length, 2);
  assert.equal(page1.json.total, totalCount);
  assert.equal(page2.json.page, 2);
  assert.notEqual(page1.json.items[0].id, page2.json.items[0].id);

  for (const badLimit of ["0", "101", "abc", "-1", "2.5"]) {
    const response = await api("GET", `/api/expenses?limit=${badLimit}`, { token: carol.token });
    assert.equal(response.status, 400, `limit=${badLimit} should fail`);
    assert.equal(response.json.error, "INVALID_PAGINATION");
  }
  for (const badPage of ["0", "abc", "-3"]) {
    const response = await api("GET", `/api/expenses?page=${badPage}`, { token: carol.token });
    assert.equal(response.status, 400, `page=${badPage} should fail`);
    assert.equal(response.json.error, "INVALID_PAGINATION");
  }

  // Budget summaries.
  const budgets = await api("GET", "/api/budgets?month=2026-12", { token: alice.token });
  assert.equal(budgets.status, 200, budgets.text);
  assert.equal(budgets.json.month, "2026-12");
  assert.deepEqual(
    budgets.json.budgets.map((budget: any) => budget.department),
    ["Engineering", "Design", "Operations"],
  );
  const engineering = budgets.json.budgets.find((budget: any) => budget.department === "Engineering");
  assert.equal(engineering.capCents, 500000);
  assert.equal(engineering.month, "2026-12");
  assert.equal(engineering.remainingCents, engineering.capCents - engineering.committedCents);

  const engineeringExpenses = allFinance.json.items.filter(
    (expense: any) =>
      expense.department === "Engineering" && expense.expenseDate.startsWith("2026-12"),
  );
  const expectedCommitted = engineeringExpenses
    .filter((expense: any) => expense.status === "approved" || expense.status === "reimbursed")
    .reduce((sum: number, expense: any) => sum + expense.amountCents, 0);
  const expectedPending = engineeringExpenses
    .filter((expense: any) => expense.status === "submitted" || expense.status === "pending_finance")
    .reduce((sum: number, expense: any) => sum + expense.amountCents, 0);
  assert.equal(engineering.committedCents, expectedCommitted);
  assert.equal(engineering.pendingCents, expectedPending);

  const defaultMonth = await api("GET", "/api/budgets", { token: carol.token });
  assert.equal(defaultMonth.status, 200);
  assert.equal(defaultMonth.json.month, "2026-12");

  const badMonth = await api("GET", "/api/budgets?month=2026-00", { token: carol.token });
  assert.equal(badMonth.status, 400);
  assert.equal(badMonth.json.error, "INVALID_MONTH");
});

test("monthly department budget cap blocks approval and leaves expense unchanged", async () => {
  const beforeBudgets = await api("GET", "/api/budgets?month=2026-12", { token: carol.token });
  assert.equal(beforeBudgets.status, 200);
  const engineeringBefore = beforeBudgets.json.budgets.find(
    (budget: any) => budget.department === "Engineering",
  );
  assert.equal(engineeringBefore.capCents, 500000);
  assert.ok(
    engineeringBefore.committedCents <= 250000,
    `precondition: committed spend should leave room for one large travel expense (got ${engineeringBefore.committedCents})`,
  );

  // First large travel expense fits and is approved by Finance.
  const firstTravel = await createExpense(alice.token, {
    title: "Team offsite venue deposit",
    merchant: "Lakeside Lodge",
    category: "travel",
    amountCents: 250000,
    receiptRef: "RCPT-VENUE-1",
  });
  assert.equal(firstTravel.status, 201, firstTravel.text);
  assert.equal((await submitExpense(alice.token, firstTravel.json.id)).status, 200);
  const firstEscalated = await api("POST", `/api/expenses/${firstTravel.json.id}/approve`, {
    token: bob.token,
  });
  assert.equal(firstEscalated.status, 200, firstEscalated.text);
  assert.equal(firstEscalated.json.status, "pending_finance");
  const firstApproved = await api("POST", `/api/expenses/${firstTravel.json.id}/approve`, {
    token: carol.token,
  });
  assert.equal(firstApproved.status, 200, firstApproved.text);
  assert.equal(firstApproved.json.status, "approved");

  const afterFirst = await api("GET", "/api/budgets?month=2026-12", { token: carol.token });
  const engineeringAfterFirst = afterFirst.json.budgets.find(
    (budget: any) => budget.department === "Engineering",
  );
  assert.equal(
    engineeringAfterFirst.committedCents,
    engineeringBefore.committedCents + 250000,
  );
  assert.ok(engineeringAfterFirst.remainingCents < 250000);

  // Second large travel expense escalates to Finance, then fails the budget check.
  const secondTravel = await createExpense(alice.token, {
    title: "Team offsite catering and lodging",
    merchant: "Lakeside Lodge",
    category: "travel",
    amountCents: 250000,
    receiptRef: "RCPT-VENUE-2",
  });
  assert.equal(secondTravel.status, 201, secondTravel.text);
  assert.equal((await submitExpense(alice.token, secondTravel.json.id)).status, 200);
  const secondEscalated = await api("POST", `/api/expenses/${secondTravel.json.id}/approve`, {
    token: bob.token,
  });
  assert.equal(secondEscalated.status, 200);
  assert.equal(secondEscalated.json.status, "pending_finance");
  const pendingAuditCount = secondEscalated.json.auditLog.length;
  const pendingUpdatedAt = secondEscalated.json.updatedAt;

  const overBudget = await api("POST", `/api/expenses/${secondTravel.json.id}/approve`, {
    token: carol.token,
  });
  assert.equal(overBudget.status, 409, overBudget.text);
  assert.equal(overBudget.json.error, "BUDGET_EXCEEDED");
  assert.equal(overBudget.json.details.capCents, 500000);
  assert.equal(overBudget.json.details.committedCents, engineeringAfterFirst.committedCents);
  assert.ok(
    overBudget.json.details.committedCents + overBudget.json.details.amountCents >
      overBudget.json.details.capCents,
  );

  const unchangedPending = await api("GET", `/api/expenses/${secondTravel.json.id}`, {
    token: alice.token,
  });
  assert.equal(unchangedPending.status, 200);
  assert.equal(unchangedPending.json.status, "pending_finance");
  assert.equal(unchangedPending.json.updatedAt, pendingUpdatedAt);
  assert.equal(unchangedPending.json.auditLog.length, pendingAuditCount);
  assert.equal(unchangedPending.json.reimbursementRef, null);

  const budgetsAfterFailure = await api("GET", "/api/budgets?month=2026-12", { token: carol.token });
  const engineeringAfterFailure = budgetsAfterFailure.json.budgets.find(
    (budget: any) => budget.department === "Engineering",
  );
  assert.equal(
    engineeringAfterFailure.committedCents,
    engineeringAfterFirst.committedCents,
  );

  // Direct manager approval is also blocked when the monthly cap would be exceeded.
  const remaining = engineeringAfterFailure.remainingCents;
  assert.ok(remaining < 20000, "precondition: remaining budget should be below $200.00");
  const officeOverBudget = await createExpense(alice.token, {
    title: "Standing desk converter",
    merchant: "DeskWorks Supply",
    category: "office",
    amountCents: 20000,
    receiptRef: "RCPT-DESK-1",
  });
  assert.equal(officeOverBudget.status, 201, officeOverBudget.text);
  assert.equal((await submitExpense(alice.token, officeOverBudget.json.id)).status, 200);
  const beforeDirect = await api("GET", `/api/expenses/${officeOverBudget.json.id}`, { token: bob.token });
  const managerBlocked = await api("POST", `/api/expenses/${officeOverBudget.json.id}/approve`, {
    token: bob.token,
  });
  assert.equal(managerBlocked.status, 409, managerBlocked.text);
  assert.equal(managerBlocked.json.error, "BUDGET_EXCEEDED");
  const afterDirect = await api("GET", `/api/expenses/${officeOverBudget.json.id}`, { token: bob.token });
  assert.equal(afterDirect.json.status, "submitted");
  assert.equal(afterDirect.json.updatedAt, beforeDirect.json.updatedAt);
  assert.equal(afterDirect.json.auditLog.length, beforeDirect.json.auditLog.length);

  // An expense that exactly fits the remaining budget is allowed (inclusive boundary).
  const exactFit = await createExpense(alice.token, {
    title: "Final team supplies",
    merchant: "Paper & Post Co.",
    category: "office",
    amountCents: remaining,
    receiptRef: "RCPT-FIT",
  });
  assert.equal(exactFit.status, 201, exactFit.text);
  assert.equal((await submitExpense(alice.token, exactFit.json.id)).status, 200);
  const fits = await api("POST", `/api/expenses/${exactFit.json.id}/approve`, { token: bob.token });
  assert.equal(fits.status, 200, fits.text);
  assert.equal(fits.json.status, "approved");

  const finalBudgets = await api("GET", "/api/budgets?month=2026-12", { token: carol.token });
  const finalEngineering = finalBudgets.json.budgets.find(
    (budget: any) => budget.department === "Engineering",
  );
  assert.equal(finalEngineering.committedCents, 500000);
  assert.equal(finalEngineering.remainingCents, 0);
});

test("second Engineering manager and Operations manager: scope, decisions, and own expenses", async () => {
  const noah = await login("noah@example.test", "EngineeringPass123!");
  const nadia = await login("nadia@example.test", "OperationsPass123!");
  assert.deepEqual([noah.user.role, noah.user.department], ["manager", "Engineering"]);
  assert.deepEqual([nadia.user.role, nadia.user.department], ["manager", "Operations"]);
  const act = (session: Session, id: string, action: string, body?: unknown) =>
    api("POST", `/api/expenses/${id}/${action}`, { token: session.token, body });
  const submitted = async (session: Session, overrides: Record<string, unknown>): Promise<string> => {
    const created = await createExpense(session.token, { category: "office", receiptRef: "RCPT-MGR", expenseDate: "2026-11-20", ...overrides });
    assert.equal(created.status, 201, created.text);
    assert.equal((await submitExpense(session.token, created.json.id)).status, 200);
    return created.json.id;
  };

  // Seed: no expense belongs to the two managers, and each sees one department.
  for (const [session, department] of [[noah, "Engineering"], [nadia, "Operations"]] as const) {
    const list = await api("GET", "/api/expenses?limit=100", { token: session.token });
    assert.ok(list.json.items.length > 0, `${department} has expenses`);
    assert.deepEqual([...new Set(list.json.items.map((expense: any) => expense.department))], [department]);
    assert.equal(list.json.items.filter((expense: any) => expense.ownerId === session.user.id).length, 0);
  }

  // Bob's own expense: Bob cannot decide on it, Noah can; Bob reopens it after the rejection.
  const bobs = await submitted(bob, { title: "Bob's desk lamp", amountCents: 9_000 });
  assert.equal((await act(bob, bobs, "approve")).json.error, "SELF_APPROVAL_FORBIDDEN");
  assert.equal((await act(nadia, bobs, "approve")).status, 403, "another department has no access");
  const rejected = await act(noah, bobs, "reject", { reason: "Please add the model name." });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.json.status, "rejected");
  assert.equal((await act(noah, bobs, "reopen")).status, 403, "only the owner reopens");
  const reopened = await act(bob, bobs, "reopen");
  assert.equal(reopened.status, 200, reopened.text);
  assert.deepEqual([reopened.json.status, reopened.json.rejectionReason], ["draft", null]);
  assert.equal((await submitExpense(bob.token, bobs)).status, 200);
  assert.equal((await act(noah, bobs, "approve")).json.status, "approved");
  const noahs = await submitted(noah, { title: "Noah's whiteboard", amountCents: 8_000 });
  assert.equal((await act(noah, noahs, "approve")).json.error, "SELF_APPROVAL_FORBIDDEN");
  assert.equal((await act(bob, noahs, "approve")).json.status, "approved");

  // Carol's escalated expense: Nadia sends it to Finance, where Carol cannot decide on it.
  const large = await submitted(carol, { title: "Carol's audit travel", category: "travel", amountCents: 150_000 });
  assert.equal((await act(noah, large, "approve")).status, 403, "Engineering managers have no access to Operations");
  const escalated = await act(nadia, large, "approve");
  assert.equal(escalated.json.status, "pending_finance");
  const selfApproval = await act(carol, large, "approve");
  assert.deepEqual([selfApproval.status, selfApproval.json.error], [403, "SELF_APPROVAL_FORBIDDEN"]);
  const selfRejection = await act(carol, large, "reject", { reason: "Rejecting my own expense." });
  assert.deepEqual([selfRejection.status, selfRejection.json.error], [403, "FORBIDDEN"]);
  assert.deepEqual((await api("GET", `/api/expenses/${large}`, { token: carol.token })).json, escalated.json, "nothing changed");

  // Reimbursement is not an approval: Finance may reimburse an own approved expense.
  const small = await submitted(carol, { title: "Carol's binders", amountCents: 6_000 });
  assert.equal((await act(nadia, small, "approve")).json.status, "approved");
  assert.equal((await act(carol, small, "reimburse")).json.status, "reimbursed");
});

test("documented request details: favicon methods, blank parameters, notes, currency-only PATCH, and check order", async () => {
  for (const method of ["GET", "HEAD"]) assert.equal((await api(method, "/favicon.ico")).status, 204, method);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const refused = await api(method, "/favicon.ico");
    assert.deepEqual([refused.status, refused.json.error, refused.headers.get("allow")], [405, "METHOD_NOT_ALLOWED", "GET, HEAD"], method);
  }

  const all = await api("GET", "/api/expenses", { token: carol.token });
  const blank = await api("GET", "/api/expenses?status=&category=&department=&search=%20&minAmountCents=&maxAmountCents=&page=&limit=", { token: carol.token });
  assert.deepEqual(blank.json, all.json, "empty query parameters count as not sent");
  assert.equal((await api("GET", "/api/budgets?month=", { token: carol.token })).json.month, TODAY.slice(0, 7));

  for (const [field, code] of [["amountCents", "INVALID_AMOUNT"], ["expenseDate", "INVALID_DATE"]] as const) {
    const missing = await createExpense(alice.token, { [field]: undefined });
    assert.deepEqual([missing.status, missing.json.error], [400, code], `missing ${field}`);
  }

  const created = await createExpense(alice.token, { notes: "  keep the spaces  " });
  assert.equal(created.json.notes, "  keep the spaces  ", "notes are stored without trimming");
  const route = `/api/expenses/${created.json.id}`;
  const currencyOnly = await api("PATCH", route, { token: alice.token, body: { currency: "USD" } });
  assert.deepEqual([currencyOnly.status, currencyOnly.json.error], [400, "VALIDATION_ERROR"]);
  assert.equal((await api("PATCH", route, { token: alice.token, body: { currency: "USD", notes: null } })).json.notes, "");

  const malformed = async (method: string, target: string, session: Session) => {
    const response = await fetch(`${baseUrl}${target}`, {
      method,
      headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
      body: "{",
    });
    return [response.status, ((await response.json()) as { error: string }).error];
  };
  assert.deepEqual(await malformed("PATCH", route, alice), [400, "INVALID_JSON"]);
  assert.deepEqual(await malformed("PATCH", route, bob), [403, "FORBIDDEN"], "PATCH checks the owner before the body");
  assert.deepEqual(await malformed("POST", `${route}/reject`, bob), [400, "INVALID_JSON"], "reject checks the body before the status");
  assert.deepEqual(await malformed("POST", `${route}/comments`, bob), [400, "INVALID_JSON"]);
  assert.equal((await submitExpense(alice.token, created.json.id)).status, 200);
  assert.deepEqual(await malformed("PATCH", route, alice), [409, "INVALID_STATE"], "PATCH checks the status before the body");
});

test("icons use the documented stroke width", async () => {
  for (const file of ["/", "/app.js"]) {
    const body = (await api("GET", file)).text.replace(/<link\b[^>]*rel=["']icon["'][^>]*>/gi, "");
    const widths = [...body.matchAll(/stroke-width=["']([\d.]+)["']/g)].map((match) => Number(match[1]));
    assert.ok(widths.length > 0, `${file} contains icons`);
    assert.deepEqual(widths.filter((width) => width < 1.8 || width > 2), [], file);
  }
});
