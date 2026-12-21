// Adversarial API checks for ClearLedger: the full invalid state-transition
// matrix, authorization edges, request robustness, exact policy boundaries,
// persistence across a restart, and requirements-intake compatibility of the
// product documents.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createServer } from "../server.ts";
import { hashPassword } from "../lib/auth.ts";
import { newId } from "../lib/domain.ts";
import { buildSeedData } from "../lib/store.ts";
import type { DepartmentName, Role, UserRecord } from "../lib/types.ts";
import { intakeRequirements } from "../../v2/requirements-intake.ts";

const DOCS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs");
const SECRET = "adversarial-test-secret";
const START = new Date("2026-12-21T12:00:00.000Z");
const TODAY = "2026-12-21";
const DAY_SECONDS = 24 * 60 * 60;
const MAX_BODY_BYTES = 1024 * 1024;

let currentNow = new Date(START.getTime());
let dataDir = "";
let baseUrl = "";
let server: ReturnType<typeof createServer>;

/** Advance the server clock so any mutation would change `updatedAt`. */
function tick(): void {
  currentNow = new Date(currentNow.getTime() + 1000);
}

interface ApiResponse {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}

interface ApiOptions {
  body?: unknown;
  raw?: string;
  token?: string;
  cookie?: string;
  headers?: Record<string, string>;
  base?: string;
}

async function api(method: string, route: string, options: ApiOptions = {}): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined || options.raw !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.cookie = options.cookie;
  const response = await fetch(`${options.base ?? baseUrl}${route}`, {
    method,
    headers,
    body: options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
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

function expectError(response: ApiResponse, status: number, code: string, context = ""): void {
  assert.equal(response.status, status, `${context} expected ${status} ${code}, got ${response.status}: ${response.text}`);
  assert.equal(response.json?.error, code, `${context} expected ${code}: ${response.text}`);
}

interface Session {
  token: string;
  cookie: string;
  user: any;
}

async function login(email: string, password: string, base?: string): Promise<Session> {
  const response = await api("POST", "/api/auth/login", { body: { email, password }, base });
  assert.equal(response.status, 200, `login ${email}: ${response.text}`);
  const setCookie = response.headers.getSetCookie()[0] ?? "";
  return { token: response.json.token, cookie: setCookie.split(";")[0], user: response.json.user };
}

async function register(email: string, name: string, department: DepartmentName): Promise<Session> {
  const response = await api("POST", "/api/auth/register", {
    body: { email, name, department, password: "RegisteredPass123!" },
  });
  assert.equal(response.status, 201, `register ${email}: ${response.text}`);
  const setCookie = response.headers.getSetCookie()[0] ?? "";
  return { token: response.json.token, cookie: setCookie.split(";")[0], user: response.json.user };
}

let alice: Session; // employee, Engineering (seeded)
let bob: Session; // manager, Engineering (seeded)
let carol: Session; // finance, Operations (seeded)
let morgan: Session; // manager, Design (pre-seeded by this suite)
let owen: Session; // manager, Operations (pre-seeded by this suite)
let fiona: Session; // finance, Engineering (pre-seeded by this suite)
let erin: Session; // employee, Engineering (registered)
let drew: Session; // employee, Design (registered)
let olga: Session; // employee, Operations (registered)

function extraUser(email: string, password: string, name: string, role: Role, department: DepartmentName): UserRecord {
  const { salt, hash } = hashPassword(password);
  return {
    id: newId("usr"),
    email,
    name,
    role,
    department,
    passwordSalt: salt,
    passwordHash: hash,
    createdAt: START.toISOString(),
  };
}

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Adversarial expense",
    merchant: "Test Merchant",
    category: "meals",
    amountCents: 1500,
    expenseDate: TODAY,
    receiptRef: "RCPT-ADV",
    notes: "",
    ...overrides,
  };
}

async function create(session: Session, overrides: Record<string, unknown> = {}): Promise<any> {
  const response = await api("POST", "/api/expenses", { token: session.token, body: payload(overrides) });
  assert.equal(response.status, 201, `create: ${response.text}`);
  return response.json;
}

async function transition(session: Session, id: string, action: string, body?: unknown): Promise<any> {
  const response = await api("POST", `/api/expenses/${id}/${action}`, { token: session.token, body });
  assert.equal(response.status, 200, `${action} ${id}: ${response.text}`);
  return response.json;
}

/** Finance can read every expense, so Carol's view is the ground truth. */
async function snapshot(id: string): Promise<any> {
  const response = await api("GET", `/api/expenses/${id}`, { token: carol.token });
  assert.equal(response.status, 200, response.text);
  return response.json;
}

async function assertUnchanged(id: string, before: any, context: string): Promise<void> {
  const after = await snapshot(id);
  assert.deepEqual(after, before, `${context}: expense must be unchanged (status, updatedAt, auditLog, every field)`);
}

const REASON = "Needs an itemized receipt before approval.";

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clearledger-adversarial-"));
  const seed = buildSeedData(START);
  seed.users.push(
    extraUser("morgan@example.test", "ManagerPass123!", "Morgan Lee", "manager", "Design"),
    extraUser("owen@example.test", "ManagerPass123!", "Owen Diaz", "manager", "Operations"),
    extraUser("fiona@example.test", "FinancePass123!", "Fiona Park", "finance", "Engineering"),
  );
  fs.writeFileSync(path.join(dataDir, "store.json"), `${JSON.stringify(seed, null, 2)}\n`);
  server = createServer({ dataDir, sessionSecret: SECRET, now: () => new Date(currentNow.getTime()) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  alice = await login("alice@example.test", "EmployeePass123!");
  bob = await login("bob@example.test", "ManagerPass123!");
  carol = await login("carol@example.test", "FinancePass123!");
  morgan = await login("morgan@example.test", "ManagerPass123!");
  owen = await login("owen@example.test", "ManagerPass123!");
  fiona = await login("fiona@example.test", "FinancePass123!");
  erin = await register("erin@example.test", "Erin Walsh", "Engineering");
  drew = await register("drew@example.test", "Drew Novak", "Design");
  olga = await register("olga@example.test", "Olga Reyes", "Operations");
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// --------------------------------------------------------------------------
// State-transition matrix
// --------------------------------------------------------------------------

type Status = "draft" | "submitted" | "pending_finance" | "approved" | "rejected" | "reimbursed";
const STATUSES: Status[] = ["draft", "submitted", "pending_finance", "approved", "rejected", "reimbursed"];

async function expenseIn(status: Status, owner: Session = alice): Promise<any> {
  const travel = status === "pending_finance";
  let expense = await create(owner, {
    title: `Matrix ${status} fixture`,
    category: travel ? "travel" : "office",
    amountCents: travel ? 150_000 : 1_500,
  });
  if (status === "draft") return expense;
  expense = await transition(owner, expense.id, "submit");
  if (status === "submitted") return expense;
  if (status === "rejected") return transition(bob, expense.id, "reject", { reason: REASON });
  expense = await transition(bob, expense.id, "approve");
  if (status === "pending_finance" || status === "approved") return expense;
  return transition(carol, expense.id, "reimburse");
}

const MATRIX_ACTIONS: Record<string, (id: string) => Promise<ApiResponse>> = {
  submit: (id) => api("POST", `/api/expenses/${id}/submit`, { token: alice.token }),
  withdraw: (id) => api("POST", `/api/expenses/${id}/withdraw`, { token: alice.token }),
  reopen: (id) => api("POST", `/api/expenses/${id}/reopen`, { token: alice.token }),
  "approve as manager": (id) => api("POST", `/api/expenses/${id}/approve`, { token: bob.token }),
  "approve as finance": (id) => api("POST", `/api/expenses/${id}/approve`, { token: carol.token }),
  "reject as manager": (id) => api("POST", `/api/expenses/${id}/reject`, { token: bob.token, body: { reason: REASON } }),
  "reject as finance": (id) => api("POST", `/api/expenses/${id}/reject`, { token: carol.token, body: { reason: REASON } }),
  reimburse: (id) => api("POST", `/api/expenses/${id}/reimburse`, { token: carol.token }),
  edit: (id) => api("PATCH", `/api/expenses/${id}`, { token: alice.token, body: { title: "Edited by matrix" } }),
  delete: (id) => api("DELETE", `/api/expenses/${id}`, { token: alice.token }),
};

// The only (status, action) pairs the lifecycle allows for these actors.
const ALLOWED: Record<Status, string[]> = {
  draft: ["submit", "edit", "delete"],
  submitted: ["withdraw", "approve as manager", "reject as manager"],
  pending_finance: ["approve as finance", "reject as finance"],
  approved: ["reimburse"],
  rejected: ["reopen"],
  reimbursed: [],
};

// Pairs whose status is valid for the action but whose actor holds the wrong role.
const WRONG_ROLE: Record<string, string[]> = {
  submitted: ["approve as finance", "reject as finance"],
  pending_finance: ["approve as manager", "reject as manager"],
};

test("state matrix: every forbidden (status, action) pair returns 409/403 and mutates nothing", async () => {
  let checked = 0;
  for (const status of STATUSES) {
    const fixture = await expenseIn(status);
    assert.equal(fixture.status, status);
    for (const [action, run] of Object.entries(MATRIX_ACTIONS)) {
      if (ALLOWED[status].includes(action)) continue;
      const before = await snapshot(fixture.id);
      tick();
      const response = await run(fixture.id);
      const context = `${action} on ${status}`;
      if ((WRONG_ROLE[status] ?? []).includes(action)) {
        expectError(response, 403, "FORBIDDEN", context);
      } else {
        expectError(response, 409, "INVALID_STATE", context);
      }
      await assertUnchanged(fixture.id, before, context);
      checked += 1;
    }
  }
  assert.equal(checked, 50, "6 statuses x 10 actions minus 10 allowed transitions");
});

test("state matrix: the right status with the wrong actor returns 403 and mutates nothing", async () => {
  const draft = await expenseIn("draft");
  const submitted = await expenseIn("submitted");
  const pending = await expenseIn("pending_finance");
  const approved = await expenseIn("approved");
  const rejected = await expenseIn("rejected");

  const cases: Array<[string, any, () => Promise<ApiResponse>, string]> = [
    ["manager submits an employee draft", draft, () => api("POST", `/api/expenses/${draft.id}/submit`, { token: bob.token }), "FORBIDDEN"],
    ["finance submits an employee draft", draft, () => api("POST", `/api/expenses/${draft.id}/submit`, { token: carol.token }), "FORBIDDEN"],
    ["manager edits an employee draft", draft, () => api("PATCH", `/api/expenses/${draft.id}`, { token: bob.token, body: { title: "Hijacked" } }), "FORBIDDEN"],
    ["finance deletes an employee draft", draft, () => api("DELETE", `/api/expenses/${draft.id}`, { token: carol.token }), "FORBIDDEN"],
    ["manager withdraws an employee submission", submitted, () => api("POST", `/api/expenses/${submitted.id}/withdraw`, { token: bob.token }), "FORBIDDEN"],
    ["owner approves own submission", submitted, () => api("POST", `/api/expenses/${submitted.id}/approve`, { token: alice.token }), "SELF_APPROVAL_FORBIDDEN"],
    ["owner rejects own submission", submitted, () => api("POST", `/api/expenses/${submitted.id}/reject`, { token: alice.token, body: { reason: REASON } }), "FORBIDDEN"],
    ["same-department employee approves", submitted, () => api("POST", `/api/expenses/${submitted.id}/approve`, { token: erin.token }), "FORBIDDEN"],
    ["other-department manager approves", submitted, () => api("POST", `/api/expenses/${submitted.id}/approve`, { token: morgan.token }), "FORBIDDEN"],
    ["owner approves own escalation", pending, () => api("POST", `/api/expenses/${pending.id}/approve`, { token: alice.token }), "SELF_APPROVAL_FORBIDDEN"],
    ["other-department manager rejects an escalation", pending, () => api("POST", `/api/expenses/${pending.id}/reject`, { token: owen.token, body: { reason: REASON } }), "FORBIDDEN"],
    ["manager reopens an employee rejection", rejected, () => api("POST", `/api/expenses/${rejected.id}/reopen`, { token: bob.token }), "FORBIDDEN"],
    ["manager reimburses", approved, () => api("POST", `/api/expenses/${approved.id}/reimburse`, { token: bob.token }), "FORBIDDEN"],
    ["owner reimburses", approved, () => api("POST", `/api/expenses/${approved.id}/reimburse`, { token: alice.token }), "FORBIDDEN"],
  ];
  for (const [context, expense, run, code] of cases) {
    const before = await snapshot(expense.id);
    tick();
    expectError(await run(), 403, code, context);
    await assertUnchanged(expense.id, before, context);
  }
});

test("finance cannot approve or reject its own escalated expense; another finance user can", async () => {
  const own = await create(fiona, { title: "Finance-owned conference travel", category: "travel", amountCents: 120_000 });
  await transition(fiona, own.id, "submit");
  const escalated = await transition(bob, own.id, "approve");
  assert.equal(escalated.status, "pending_finance");

  const before = await snapshot(own.id);
  tick();
  expectError(await api("POST", `/api/expenses/${own.id}/approve`, { token: fiona.token }), 403, "SELF_APPROVAL_FORBIDDEN");
  expectError(
    await api("POST", `/api/expenses/${own.id}/reject`, { token: fiona.token, body: { reason: REASON } }),
    403,
    "FORBIDDEN",
  );
  await assertUnchanged(own.id, before, "finance self-review");

  const approved = await transition(carol, own.id, "approve");
  assert.equal(approved.status, "approved");
  assert.equal(approved.auditLog.at(-1).actorId, carol.user.id);
});

// --------------------------------------------------------------------------
// Authorization isolation
// --------------------------------------------------------------------------

test("callers without read access get 403 before any state rule (no status disclosure)", async () => {
  const engineeringDraft = await expenseIn("draft");
  const engineeringApproved = await expenseIn("approved");
  const designSubmitted = await create(drew, { title: "Design tablet stylus", category: "office", amountCents: 4_000 });
  await transition(drew, designSubmitted.id, "submit");

  const outsiders: Array<[string, Session, any]> = [
    ["same-department employee on a draft", erin, engineeringDraft],
    ["same-department employee on an approved expense", erin, engineeringApproved],
    ["other-department manager on a draft", morgan, engineeringDraft],
    ["other-department manager on an approved expense", owen, engineeringApproved],
    ["other-department manager on a submitted expense", bob, designSubmitted],
  ];
  for (const [context, actor, expense] of outsiders) {
    const before = await snapshot(expense.id);
    tick();
    expectError(await api("GET", `/api/expenses/${expense.id}`, { token: actor.token }), 403, "FORBIDDEN", `${context} read`);
    expectError(await api("POST", `/api/expenses/${expense.id}/approve`, { token: actor.token }), 403, "FORBIDDEN", `${context} approve`);
    expectError(
      await api("POST", `/api/expenses/${expense.id}/reject`, { token: actor.token, body: { reason: REASON } }),
      403,
      "FORBIDDEN",
      `${context} reject`,
    );
    expectError(
      await api("POST", `/api/expenses/${expense.id}/reject`, { token: actor.token, raw: "{not json" }),
      403,
      "FORBIDDEN",
      `${context} reject with a malformed body`,
    );
    expectError(
      await api("POST", `/api/expenses/${expense.id}/comments`, { token: actor.token, body: { body: "Peeking in" } }),
      403,
      "FORBIDDEN",
      `${context} comment`,
    );
    for (const action of ["submit", "withdraw", "reopen", "reimburse"]) {
      expectError(await api("POST", `/api/expenses/${expense.id}/${action}`, { token: actor.token }), 403, "FORBIDDEN", `${context} ${action}`);
    }
    expectError(await api("PATCH", `/api/expenses/${expense.id}`, { token: actor.token, body: { title: "Hijack" } }), 403, "FORBIDDEN", `${context} edit`);
    expectError(await api("DELETE", `/api/expenses/${expense.id}`, { token: actor.token }), 403, "FORBIDDEN", `${context} delete`);
    await assertUnchanged(expense.id, before, context);
  }

  // Unknown IDs are 404 for everyone, before any role or state rule.
  for (const actor of [alice, bob, carol, erin]) {
    expectError(await api("POST", "/api/expenses/exp_does_not_exist/approve", { token: actor.token }), 404, "NOT_FOUND");
    expectError(await api("GET", "/api/expenses/exp_does_not_exist", { token: actor.token }), 404, "NOT_FOUND");
  }
});

test("cross-department manager isolation on list, read, approve, reject and comment", async () => {
  const engineeringSubmitted = await expenseIn("submitted");
  const designSubmitted = await create(drew, { title: "Design license seat", category: "software", amountCents: 2_000 });
  await transition(drew, designSubmitted.id, "submit");

  const morganList = await api("GET", "/api/expenses?limit=100", { token: morgan.token });
  assert.equal(morganList.status, 200);
  assert.ok(morganList.json.items.length > 0);
  assert.ok(morganList.json.items.every((expense: any) => expense.department === "Design"));
  const bobList = await api("GET", "/api/expenses?limit=100&department=Design", { token: bob.token });
  assert.equal(bobList.json.total, 0, "a department filter must not widen a manager's visibility");

  for (const [manager, foreign] of [
    [morgan, engineeringSubmitted],
    [bob, designSubmitted],
  ] as Array<[Session, any]>) {
    const before = await snapshot(foreign.id);
    tick();
    expectError(await api("GET", `/api/expenses/${foreign.id}`, { token: manager.token }), 403, "FORBIDDEN");
    expectError(await api("POST", `/api/expenses/${foreign.id}/approve`, { token: manager.token }), 403, "FORBIDDEN");
    expectError(await api("POST", `/api/expenses/${foreign.id}/reject`, { token: manager.token, body: { reason: REASON } }), 403, "FORBIDDEN");
    expectError(await api("POST", `/api/expenses/${foreign.id}/comments`, { token: manager.token, body: { body: "Hello" } }), 403, "FORBIDDEN");
    await assertUnchanged(foreign.id, before, "cross-department manager");
  }

  // Positive control: the right manager can comment on and reject the same expense.
  const comment = await api("POST", `/api/expenses/${designSubmitted.id}/comments`, { token: morgan.token, body: { body: "Please add the seat count." } });
  assert.equal(comment.status, 201);
  const rejected = await transition(morgan, designSubmitted.id, "reject", { reason: REASON });
  assert.equal(rejected.status, "rejected");
});

// --------------------------------------------------------------------------
// Sessions and credentials
// --------------------------------------------------------------------------

test("tokens expire after exactly 7 days and revoked tokens stay revoked", async () => {
  const saved = currentNow;
  const issuedAt = new Date(currentNow.getTime());
  const session = await login("erin@example.test", "RegisteredPass123!");

  currentNow = new Date(issuedAt.getTime() + (7 * DAY_SECONDS - 1) * 1000);
  assert.equal((await api("GET", "/api/auth/me", { token: session.token })).status, 200, "valid one second before expiry");
  currentNow = new Date(issuedAt.getTime() + 7 * DAY_SECONDS * 1000);
  expectError(await api("GET", "/api/auth/me", { token: session.token }), 401, "UNAUTHENTICATED", "at expiry");
  currentNow = new Date(issuedAt.getTime() + (7 * DAY_SECONDS + 1) * 1000);
  expectError(await api("GET", "/api/auth/me", { token: session.token }), 401, "UNAUTHENTICATED", "after expiry");
  expectError(await api("GET", "/api/auth/me", { cookie: session.cookie }), 401, "UNAUTHENTICATED", "expired cookie");
  currentNow = saved;

  // Revoke via the Authorization header, then via the cookie.
  const viaHeader = await login("erin@example.test", "RegisteredPass123!");
  assert.equal((await api("POST", "/api/auth/logout", { token: viaHeader.token })).status, 204);
  expectError(await api("GET", "/api/auth/me", { token: viaHeader.token }), 401, "UNAUTHENTICATED");
  expectError(await api("GET", "/api/expenses", { token: viaHeader.token }), 401, "UNAUTHENTICATED");
  expectError(await api("GET", "/api/auth/me", { cookie: viaHeader.cookie }), 401, "UNAUTHENTICATED", "same token as a cookie");

  const viaCookie = await login("erin@example.test", "RegisteredPass123!");
  assert.equal((await api("POST", "/api/auth/logout", { cookie: viaCookie.cookie })).status, 204);
  expectError(await api("GET", "/api/auth/me", { cookie: viaCookie.cookie }), 401, "UNAUTHENTICATED");
  expectError(await api("GET", "/api/auth/me", { token: viaCookie.token }), 401, "UNAUTHENTICATED");

  // Logging out with junk or foreign-secret tokens is harmless and still clears the cookie.
  for (const junk of ["junk", "a.b", "x".repeat(4000)]) {
    const response = await api("POST", "/api/auth/logout", { token: junk });
    assert.equal(response.status, 204);
    assert.match(response.headers.get("set-cookie") ?? "", /Max-Age=0/);
  }
  const fresh = await login("erin@example.test", "RegisteredPass123!");
  assert.equal((await api("GET", "/api/auth/me", { token: fresh.token })).status, 200);
});

test("an Authorization header is the only credential when present (no cookie fallback)", async () => {
  const bobSession = await login("bob@example.test", "ManagerPass123!");
  await api("POST", "/api/auth/logout", { token: bobSession.token });

  const me = (headers: Record<string, string>) => api("GET", "/api/auth/me", { headers });
  expectError(await me({ authorization: "Bearer garbage", cookie: alice.cookie }), 401, "UNAUTHENTICATED", "invalid bearer + valid cookie");
  expectError(await me({ authorization: `Bearer ${bobSession.token}`, cookie: alice.cookie }), 401, "UNAUTHENTICATED", "revoked bearer + valid cookie");
  expectError(await me({ authorization: `Basic ${Buffer.from("a:b").toString("base64")}`, cookie: alice.cookie }), 401, "UNAUTHENTICATED", "non-bearer scheme + valid cookie");
  expectError(await me({ authorization: "Bearer", cookie: alice.cookie }), 401, "UNAUTHENTICATED", "empty bearer + valid cookie");

  const both = await me({ authorization: `Bearer ${bob.token}`, cookie: alice.cookie });
  assert.equal(both.status, 200);
  assert.equal(both.json.user.email, "bob@example.test", "the bearer token wins over the cookie");
  const cookieOnly = await me({ cookie: `__proto__=x; constructor=y; ${alice.cookie}` });
  assert.equal(cookieOnly.status, 200);
  assert.equal(cookieOnly.json.user.email, "alice@example.test");
  const lowercaseScheme = await me({ authorization: `bearer ${carol.token}` });
  assert.equal(lowercaseScheme.json.user.email, "carol@example.test", "the scheme is case-insensitive");

  // Tampered and foreign-secret tokens.
  const [payloadPart, signature] = alice.token.split(".");
  const forgedPayload = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")), sub: carol.user.id }),
  ).toString("base64url");
  expectError(await me({ authorization: `Bearer ${forgedPayload}.${signature}` }), 401, "UNAUTHENTICATED", "forged subject");
  const badSignature = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
  expectError(await me({ authorization: `Bearer ${payloadPart}.${badSignature}` }), 401, "UNAUTHENTICATED", "bad signature");
  expectError(await me({ authorization: `Bearer ${alice.token}.extra` }), 401, "UNAUTHENTICATED", "three segments");
});

test("login does not reveal whether an email exists", async () => {
  const unknown = await api("POST", "/api/auth/login", { body: { email: "nobody@example.test", password: "Whatever123!" } });
  const wrong = await api("POST", "/api/auth/login", { body: { email: "alice@example.test", password: "Whatever123!" } });
  expectError(unknown, 401, "INVALID_CREDENTIALS");
  expectError(wrong, 401, "INVALID_CREDENTIALS");
  assert.equal(unknown.json.message, wrong.json.message);
  expectError(await api("POST", "/api/auth/login", { body: {} }), 401, "INVALID_CREDENTIALS");
  expectError(await api("POST", "/api/auth/login", { body: { email: ["alice@example.test"], password: 5 } }), 401, "INVALID_CREDENTIALS");
});

// --------------------------------------------------------------------------
// Request robustness
// --------------------------------------------------------------------------

test("malformed and non-object JSON bodies return 400 INVALID_JSON", async () => {
  const draft = await expenseIn("draft");
  const submitted = await expenseIn("submitted");
  const targets: Array<[string, string, Session | null]> = [
    ["POST", "/api/expenses", alice],
    ["PATCH", `/api/expenses/${draft.id}`, alice],
    ["POST", `/api/expenses/${submitted.id}/reject`, bob],
    ["POST", `/api/expenses/${draft.id}/comments`, alice],
    ["POST", "/api/auth/login", null],
    ["POST", "/api/auth/register", null],
  ];
  for (const [method, route, session] of targets) {
    for (const raw of ['{"title":', "{'a':1}", "[]", '"str"', "42", "null", "true", "[1,2]"]) {
      expectError(await api(method, route, { raw, token: session?.token }), 400, "INVALID_JSON", `${method} ${route} ${raw}`);
    }
  }
  assert.equal((await snapshot(draft.id)).title, draft.title);
  assert.equal((await snapshot(submitted.id)).status, "submitted");
});

test("body size: exactly 1 MB is accepted, 1 MB + 1 byte is 413, and the connection stays usable", async () => {
  const json = JSON.stringify(payload({ title: "Exactly one megabyte" }));
  const exact = json + " ".repeat(MAX_BODY_BYTES - Buffer.byteLength(json));
  assert.equal(Buffer.byteLength(exact), MAX_BODY_BYTES);
  const accepted = await api("POST", "/api/expenses", { token: alice.token, raw: exact });
  assert.equal(accepted.status, 201, accepted.text);

  for (const size of [MAX_BODY_BYTES + 1, 2 * MAX_BODY_BYTES, 20 * MAX_BODY_BYTES]) {
    const oversized = json + " ".repeat(size - Buffer.byteLength(json));
    for (const route of ["/api/expenses", "/api/auth/login"]) {
      expectError(await api("POST", route, { token: alice.token, raw: oversized }), 413, "PAYLOAD_TOO_LARGE", `${size} bytes to ${route}`);
      // The next requests on the keep-alive pool must not be reset.
      assert.equal((await api("GET", "/api/health")).status, 200);
      assert.equal((await api("GET", "/api/health")).status, 200);
    }
  }
});

test("wrong HTTP methods return 405 with an exact Allow header, even without a session", async () => {
  const id = (await expenseIn("draft")).id;
  const cases: Array<[string, string, string]> = [
    ["PUT", "/api/expenses", "GET, POST"],
    ["DELETE", "/api/health", "GET"],
    ["GET", "/api/auth/login", "POST"],
    ["GET", "/api/auth/register", "POST"],
    ["GET", "/api/auth/logout", "POST"],
    ["POST", "/api/auth/me", "GET"],
    ["POST", "/api/budgets", "GET"],
    ["POST", "/api/expenses/export.csv", "GET"],
    ["PUT", `/api/expenses/${id}`, "GET, PATCH, DELETE"],
    ["POST", `/api/expenses/${id}`, "GET, PATCH, DELETE"],
    ["GET", `/api/expenses/${id}/approve`, "POST"],
    ["DELETE", `/api/expenses/${id}/comments`, "POST"],
    ["POST", "/", "GET, HEAD"],
    ["DELETE", "/app.js", "GET, HEAD"],
  ];
  for (const [method, route, allow] of cases) {
    for (const token of [undefined, alice.token]) {
      const response = await api(method, route, { token });
      expectError(response, 405, "METHOD_NOT_ALLOWED", `${method} ${route}`);
      assert.equal(response.headers.get("allow"), allow, `${method} ${route}`);
    }
  }
  const head = await fetch(`${baseUrl}/`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("invalid URL encoding, unknown routes, and security headers", async () => {
  for (const route of ["/api/expenses/%E0%A4%A", "/api/expenses/%ZZ", "/api/expenses/%E0%A4%A/submit", "/api/expenses/%/comments"]) {
    const method = route.endsWith("/submit") || route.endsWith("/comments") ? "POST" : "GET";
    expectError(await api(method, route, { token: alice.token }), 400, "BAD_REQUEST", route);
  }
  // A percent-encoded ID that decodes to a real ID still resolves.
  const draft = await expenseIn("draft");
  const encoded = draft.id.split("").map((ch: string) => `%${ch.charCodeAt(0).toString(16)}`).join("");
  assert.equal((await api("GET", `/api/expenses/${encoded}`, { token: alice.token })).status, 200);

  for (const route of ["/api/unknown", "/api/expenses/", "/api/expenses/a/b/c", "/../server.ts", "/lib/auth.ts", "/.data/store.json"]) {
    expectError(await api("GET", route, { token: alice.token }), 404, "NOT_FOUND", route);
  }
  for (const route of ["/api/health", "/", "/app.js", "/api/expenses"]) {
    const response = await api("GET", route, { token: alice.token });
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", route);
    assert.equal(response.headers.get("x-frame-options"), "DENY", route);
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/, route);
  }
});

test("prototype-pollution keys in JSON bodies are inert", async () => {
  const pollution = '"__proto__":{"isAdmin":true,"status":"approved","role":"finance","amountCents":5},"constructor":{"prototype":{"polluted":"yes"}}';
  const fields = JSON.stringify(payload({ title: "Prototype probe" })).slice(1, -1);
  const created = await api("POST", "/api/expenses", { token: alice.token, raw: `{${pollution},${fields},"status":"approved","department":"Design","ownerId":"usr_x"}` });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.status, "draft");
  assert.equal(created.json.department, "Engineering");
  assert.equal(created.json.ownerId, alice.user.id);
  assert.equal(created.json.amountCents, 1500);
  assert.equal(Object.hasOwn(created.json, "isAdmin"), false);
  assert.equal(Object.hasOwn(created.json, "polluted"), false);

  const patched = await api("PATCH", `/api/expenses/${created.json.id}`, { token: alice.token, raw: `{${pollution},"title":"Prototype probe edited"}` });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.status, "draft");

  const registered = await api("POST", "/api/auth/register", {
    raw: `{${pollution},"email":"proto@example.test","name":"Proto User","department":"Design","password":"ProtoPass1234","role":"finance"}`,
  });
  assert.equal(registered.status, 201, registered.text);
  assert.equal(registered.json.user.role, "employee");

  const plain: any = {};
  assert.equal(plain.isAdmin, undefined);
  assert.equal(plain.polluted, undefined);
  assert.equal(plain.status, undefined);
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "store.json"), "utf8"));
  const storedExpense = stored.expenses.find((expense: any) => expense.id === created.json.id);
  assert.deepEqual(Object.keys(storedExpense).sort(), Object.keys(created.json).sort());
  assert.equal(stored.users.find((user: any) => user.email === "proto@example.test").role, "employee");
});

test("XSS-shaped strings are stored verbatim and served as JSON, never HTML", async () => {
  const hostile = {
    title: `<img src=x onerror="window.__xss=1">`,
    merchant: `"><script>alert(1)</script>`,
    notes: `</textarea><svg onload=alert(1)> & 'quotes' "double"`,
    receiptRef: `<b>RCPT</b>`,
  };
  const created = await create(alice, { ...hostile, category: "office", amountCents: 2_000 });
  for (const [key, value] of Object.entries(hostile)) assert.equal(created[key], value, key);
  const comment = await api("POST", `/api/expenses/${created.id}/comments`, { token: alice.token, body: { body: `<b onmouseover=alert(1)>hi</b>` } });
  assert.equal(comment.json.comment.body, `<b onmouseover=alert(1)>hi</b>`);
  const read = await api("GET", `/api/expenses/${created.id}`, { token: alice.token });
  assert.match(read.headers.get("content-type") ?? "", /^application\/json/);
  for (const [key, value] of Object.entries(hostile)) assert.equal(read.json[key], value, key);
  assert.equal(read.json.comments[0].body, `<b onmouseover=alert(1)>hi</b>`);
});

// --------------------------------------------------------------------------
// Policy boundaries
// --------------------------------------------------------------------------

async function budgetFor(department: DepartmentName, month: string): Promise<any> {
  const response = await api("GET", `/api/budgets?month=${month}`, { token: carol.token });
  assert.equal(response.status, 200);
  return response.json.budgets.find((budget: any) => budget.department === department);
}

/** Approve expenses until the department's committed spend for that month equals `target`. */
async function commitUntil(
  owner: Session,
  manager: Session,
  department: DepartmentName,
  month: string,
  expenseDate: string,
  target: number,
): Promise<void> {
  let committed = (await budgetFor(department, month)).committedCents;
  assert.ok(committed <= target, `${department} ${month} already committed ${committed} > ${target}`);
  while (committed < target) {
    const chunk = Math.min(250_000, target - committed);
    const expense = await create(owner, { title: `Budget filler ${chunk}`, category: "travel", amountCents: chunk, expenseDate });
    await transition(owner, expense.id, "submit");
    const afterManager = await transition(manager, expense.id, "approve");
    if (afterManager.status === "pending_finance") await transition(carol, expense.id, "approve");
    committed = (await budgetFor(department, month)).committedCents;
  }
  assert.equal(committed, target);
}

test("budget: committed + amount === cap is approved; one more cent is 409 with zero mutation", async () => {
  const cap = 300_000;
  await commitUntil(drew, morgan, "Design", "2026-12", TODAY, cap - 5_000);
  const pendingBefore = (await budgetFor("Design", "2026-12")).pendingCents;

  const overByOneCent = await create(drew, { title: "Over by one cent", category: "meals", amountCents: 5_001 });
  await transition(drew, overByOneCent.id, "submit");
  const exactFit = await create(drew, { title: "Exact fit", category: "meals", amountCents: 5_000 });
  await transition(drew, exactFit.id, "submit");

  let before = await snapshot(overByOneCent.id);
  tick();
  let rejected = await api("POST", `/api/expenses/${overByOneCent.id}/approve`, { token: morgan.token });
  expectError(rejected, 409, "BUDGET_EXCEEDED");
  assert.deepEqual(rejected.json.details, {
    department: "Design",
    month: "2026-12",
    capCents: cap,
    committedCents: cap - 5_000,
    remainingCents: 5_000,
    amountCents: 5_001,
  });
  await assertUnchanged(overByOneCent.id, before, "budget exceeded by one cent");

  const fit = await transition(morgan, exactFit.id, "approve");
  assert.equal(fit.status, "approved");
  const budget = await budgetFor("Design", "2026-12");
  assert.equal(budget.committedCents, cap);
  assert.equal(budget.remainingCents, 0);
  assert.equal(budget.pendingCents, pendingBefore + 5_001, "pending spend does not reduce the remaining budget");

  before = await snapshot(overByOneCent.id);
  tick();
  rejected = await api("POST", `/api/expenses/${overByOneCent.id}/approve`, { token: morgan.token });
  expectError(rejected, 409, "BUDGET_EXCEEDED");
  assert.equal(rejected.json.details.remainingCents, 0);
  await assertUnchanged(overByOneCent.id, before, "budget at cap");
});

test("budget: the month comes from expenseDate, and escalation skips the check until Finance approval", async () => {
  const cap = 400_000;
  await commitUntil(olga, owen, "Operations", "2026-11", "2026-11-15", cap);
  const decemberBefore = await budgetFor("Operations", "2026-12");

  const november = await create(olga, { title: "November cent", amountCents: 1, receiptRef: null, expenseDate: "2026-11-17" });
  await transition(olga, november.id, "submit");
  const december = await create(olga, { title: "December cent", amountCents: 1, receiptRef: null, expenseDate: "2026-12-20" });
  await transition(olga, december.id, "submit");

  const before = await snapshot(november.id);
  tick();
  const blocked = await api("POST", `/api/expenses/${november.id}/approve`, { token: owen.token });
  expectError(blocked, 409, "BUDGET_EXCEEDED");
  assert.equal(blocked.json.details.month, "2026-11");
  assert.equal(blocked.json.details.remainingCents, 0);
  await assertUnchanged(november.id, before, "previous month at cap");

  const allowed = await transition(owen, december.id, "approve");
  assert.equal(allowed.status, "approved", "December has its own budget even though November is full");
  assert.equal((await budgetFor("Operations", "2026-12")).committedCents, decemberBefore.committedCents + 1);
  assert.equal((await budgetFor("Operations", "2026-11")).committedCents, cap);

  // Escalation never checks the budget; Finance final approval does.
  const large = await create(olga, { title: "November summit", category: "travel", amountCents: 200_000, expenseDate: "2026-11-18" });
  await transition(olga, large.id, "submit");
  const escalated = await transition(owen, large.id, "approve");
  assert.equal(escalated.status, "pending_finance");
  const pendingBefore = await snapshot(large.id);
  tick();
  expectError(await api("POST", `/api/expenses/${large.id}/approve`, { token: carol.token }), 409, "BUDGET_EXCEEDED");
  await assertUnchanged(large.id, pendingBefore, "finance approval over the previous month's cap");
});

test("dates: real calendar days only, including leap days", async () => {
  const invalid = ["2026-02-29", "2026-02-30", "2026-04-31", "2026-13-01", "2026-12-32", "2026-00-10", "2026-1-05", "26-12-01", "2026-12-21T00:00:00Z", " 2026-12-21", "", 20261221, null, true];
  for (const expenseDate of invalid) {
    expectError(await api("POST", "/api/expenses", { token: alice.token, body: payload({ expenseDate }) }), 400, "INVALID_DATE", String(expenseDate));
  }
  const missing = payload();
  delete missing.expenseDate;
  expectError(await api("POST", "/api/expenses", { token: alice.token, body: missing }), 400, "INVALID_DATE", "missing");
  // 2024-02-29 is a real date, so it fails the window rule, not the calendar rule.
  expectError(await api("POST", "/api/expenses", { token: alice.token, body: payload({ expenseDate: "2024-02-29" }) }), 400, "EXPENSE_TOO_OLD");

  const saved = currentNow;
  try {
    currentNow = new Date("2028-03-15T12:00:00.000Z");
    const leapSession = await login("alice@example.test", "EmployeePass123!");
    const leap = await api("POST", "/api/expenses", { token: leapSession.token, body: payload({ title: "Leap day lunch", expenseDate: "2028-02-29" }) });
    assert.equal(leap.status, 201, leap.text);
    expectError(await api("POST", "/api/expenses", { token: leapSession.token, body: payload({ expenseDate: "2027-02-29" }) }), 400, "INVALID_DATE");
    expectError(await api("POST", "/api/expenses", { token: leapSession.token, body: payload({ expenseDate: "2028-03-16" }) }), 400, "FUTURE_DATE_NOT_ALLOWED");
    // The leap-day draft goes stale exactly 91 days later (submit re-checks the window).
    currentNow = new Date("2028-05-30T12:00:00.000Z");
    const late = await login("alice@example.test", "EmployeePass123!");
    expectError(await api("POST", `/api/expenses/${leap.json.id}/submit`, { token: late.token }), 400, "EXPENSE_TOO_OLD");
    currentNow = new Date("2028-05-29T12:00:00.000Z");
    assert.equal((await api("POST", `/api/expenses/${leap.json.id}/submit`, { token: late.token })).status, 200, "90 days later is still allowed");
  } finally {
    currentNow = saved;
  }
});

test("amounts: overflow, negative zero, decimals, strings and caps", async () => {
  for (const amountCents of [0, -0, -1, 1.5, 0.01, "5000", 1e21, Number.MAX_SAFE_INTEGER + 2, 1_000_001, null, [], {}]) {
    expectError(
      await api("POST", "/api/expenses", { token: alice.token, body: payload({ category: "travel", amountCents }) }),
      400,
      "INVALID_AMOUNT",
      JSON.stringify(amountCents),
    );
  }
  for (const [category, cap] of [["meals", 7_500], ["office", 30_000], ["software", 50_000], ["other", 100_000], ["travel", 250_000]] as const) {
    assert.equal((await api("POST", "/api/expenses", { token: alice.token, body: payload({ category, amountCents: cap }) })).status, 201, `${category} at cap`);
    expectError(await api("POST", "/api/expenses", { token: alice.token, body: payload({ category, amountCents: cap + 1 }) }), 400, "CATEGORY_CAP_EXCEEDED", `${category} cap + 1`);
  }
  // Precedence: amount before currency before fields before date before cap.
  expectError(await api("POST", "/api/expenses", { token: alice.token, body: payload({ amountCents: 0, currency: "EUR", title: "" }) }), 400, "INVALID_AMOUNT");
  expectError(await api("POST", "/api/expenses", { token: alice.token, body: payload({ currency: "EUR", title: "" }) }), 400, "INVALID_CURRENCY");
  expectError(await api("POST", "/api/expenses", { token: alice.token, body: payload({ title: "", expenseDate: "bad" }) }), 400, "VALIDATION_ERROR");
  expectError(await api("POST", "/api/expenses", { token: alice.token, body: payload({ expenseDate: "bad", amountCents: 9_999 }) }), 400, "INVALID_DATE");
});

test("PATCH: category change re-checks the cap, null vs omitted, no updatable fields, precedence", async () => {
  const draft = await create(alice, { title: "Software to re-categorize", category: "software", amountCents: 20_000, notes: "keep me" });

  let before = await snapshot(draft.id);
  tick();
  const capped = await api("PATCH", `/api/expenses/${draft.id}`, { token: alice.token, body: { category: "meals" } });
  expectError(capped, 400, "CATEGORY_CAP_EXCEEDED");
  assert.deepEqual(capped.json.details, { category: "meals", capCents: 7_500, amountCents: 20_000 });
  await assertUnchanged(draft.id, before, "category change over the cap");

  for (const body of [{}, { status: "approved", department: "Design", ownerId: "usr_x", id: "exp_x" }, { currency: "USD" }]) {
    before = await snapshot(draft.id);
    tick();
    expectError(await api("PATCH", `/api/expenses/${draft.id}`, { token: alice.token, body }), 400, "VALIDATION_ERROR", JSON.stringify(body));
    await assertUnchanged(draft.id, before, `no updatable fields ${JSON.stringify(body)}`);
  }
  for (const [body, code] of [
    [{ currency: "EUR" }, "INVALID_CURRENCY"],
    [{ currency: null, title: "Fine title" }, "INVALID_CURRENCY"],
    [{ amountCents: 0, currency: "EUR" }, "INVALID_AMOUNT"],
    [{ title: null }, "VALIDATION_ERROR"],
    [{ merchant: "x" }, "VALIDATION_ERROR"],
    [{ notes: 42 }, "VALIDATION_ERROR"],
    [{ notes: "n".repeat(501) }, "VALIDATION_ERROR"],
    [{ receiptRef: "r".repeat(81) }, "VALIDATION_ERROR"],
    [{ expenseDate: "2026-12-22" }, "FUTURE_DATE_NOT_ALLOWED"],
  ] as Array<[Record<string, unknown>, string]>) {
    before = await snapshot(draft.id);
    tick();
    expectError(await api("PATCH", `/api/expenses/${draft.id}`, { token: alice.token, body }), 400, code, JSON.stringify(body).slice(0, 60));
    await assertUnchanged(draft.id, before, `invalid PATCH ${code}`);
  }

  const office = await api("PATCH", `/api/expenses/${draft.id}`, { token: alice.token, body: { category: "office" } });
  assert.equal(office.status, 200);
  assert.equal(office.json.category, "office");
  assert.equal(office.json.notes, "keep me", "omitted fields are preserved");
  assert.equal(office.json.receiptRef, "RCPT-ADV");
  assert.equal(office.json.auditLog.at(-1).detail, "Updated fields: category.");

  const cleared = await api("PATCH", `/api/expenses/${draft.id}`, { token: alice.token, body: { receiptRef: null, notes: null } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.receiptRef, null);
  assert.equal(cleared.json.notes, "");
  const blank = await api("PATCH", `/api/expenses/${draft.id}`, { token: alice.token, body: { receiptRef: "   " } });
  assert.equal(blank.json.receiptRef, null, "whitespace-only receipt references become null");
});

test("receipt threshold: whitespace-only receiptRef at $50.00 is missing; $49.99 needs none", async () => {
  for (const receiptRef of ["   ", "\t\n", ""]) {
    const expense = await create(alice, { title: "Fifty dollar lunch", amountCents: 5_000, receiptRef });
    assert.equal(expense.receiptRef, null);
    const before = await snapshot(expense.id);
    tick();
    const blocked = await api("POST", `/api/expenses/${expense.id}/submit`, { token: alice.token });
    expectError(blocked, 400, "RECEIPT_REQUIRED");
    assert.deepEqual(blocked.json.details, { amountCents: 5_000, thresholdCents: 5_000 });
    await assertUnchanged(expense.id, before, "receipt required");
  }
  const small = await create(alice, { title: "Forty-nine ninety-nine", amountCents: 4_999, receiptRef: null });
  assert.equal((await transition(alice, small.id, "submit")).status, "submitted");
});

test("comment length 0/1/500/501 and rejection reason length 9/10/500/501", async () => {
  const draft = await expenseIn("draft");
  for (const [body, status] of [
    ["", 400],
    ["   \n\t ", 400],
    [42, 400],
    [null, 400],
    ["a", 201],
    ["c".repeat(500), 201],
    [`  ${"c".repeat(500)}  `, 201],
    ["c".repeat(501), 400],
  ] as Array<[unknown, number]>) {
    const before = await snapshot(draft.id);
    tick();
    const response = await api("POST", `/api/expenses/${draft.id}/comments`, { token: alice.token, body: { body } });
    assert.equal(response.status, status, `comment ${JSON.stringify(body)?.slice(0, 20)}: ${response.text}`);
    if (status === 400) {
      assert.equal(response.json.error, "VALIDATION_ERROR");
      await assertUnchanged(draft.id, before, "invalid comment");
    } else {
      assert.equal(response.json.comment.body, String(body).trim());
    }
  }
  assert.equal((await snapshot(draft.id)).comments.length, 3);

  for (const [reason, status, code] of [
    [undefined, 400, "REJECTION_REASON_TOO_SHORT"],
    ["r".repeat(9), 400, "REJECTION_REASON_TOO_SHORT"],
    [`   ${"r".repeat(9)}   `, 400, "REJECTION_REASON_TOO_SHORT"],
    [12345678901, 400, "REJECTION_REASON_TOO_SHORT"],
    ["r".repeat(501), 400, "VALIDATION_ERROR"],
    ["r".repeat(10), 200, ""],
    ["r".repeat(500), 200, ""],
  ] as Array<[unknown, number, string]>) {
    const submitted = await expenseIn("submitted");
    const before = await snapshot(submitted.id);
    tick();
    const response = await api("POST", `/api/expenses/${submitted.id}/reject`, { token: bob.token, body: { reason } });
    if (status === 400) {
      expectError(response, 400, code, `reason ${JSON.stringify(reason)?.slice(0, 20)}`);
      await assertUnchanged(submitted.id, before, "invalid rejection reason");
    } else {
      assert.equal(response.status, 200, response.text);
      assert.equal(response.json.status, "rejected");
      assert.equal(response.json.rejectionReason, reason);
    }
  }
});

test("list filters: amount range validation, pagination edges, and visibility", async () => {
  expectError(await api("GET", "/api/expenses?minAmountCents=500&maxAmountCents=100", { token: carol.token }), 400, "VALIDATION_ERROR");
  for (const query of ["minAmountCents=-1", "maxAmountCents=1e3", "minAmountCents=1.5", "maxAmountCents=99999999999999999999", "status=paid", "category=food", "department=Sales"]) {
    expectError(await api("GET", `/api/expenses?${query}`, { token: carol.token }), 400, "VALIDATION_ERROR", query);
  }
  for (const query of ["page=0", "page=-1", "page=1.5", "limit=0", "limit=101", "limit=abc"]) {
    expectError(await api("GET", `/api/expenses?${query}`, { token: carol.token }), 400, "INVALID_PAGINATION", query);
  }
  const equal = await api("GET", "/api/expenses?minAmountCents=1500&maxAmountCents=1500&limit=100", { token: carol.token });
  assert.equal(equal.status, 200);
  assert.ok(equal.json.items.length > 0 && equal.json.items.every((expense: any) => expense.amountCents === 1500));
  const all = await api("GET", "/api/expenses?limit=1", { token: carol.token });
  const beyond = await api("GET", `/api/expenses?limit=100&page=${Math.ceil(all.json.total / 100) + 1}`, { token: carol.token });
  assert.deepEqual(beyond.json.items, []);
  assert.equal(beyond.json.total, all.json.total);

  const erinList = await api("GET", "/api/expenses?limit=100", { token: erin.token });
  assert.ok(erinList.json.items.every((expense: any) => expense.ownerId === erin.user.id));
});

test("CSV export escapes hostile text per RFC 4180", async () => {
  const hostile = await create(alice, {
    title: `Lunch, "client" review\r\nline two`,
    merchant: `Cafe "Ola", Downtown`,
    category: "meals",
    amountCents: 3_000,
  });
  await transition(alice, hostile.id, "submit");
  await transition(bob, hostile.id, "approve");
  const csv = await api("GET", "/api/expenses/export.csv?month=2026-12", { token: carol.token });
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get("content-disposition"), 'attachment; filename="clearledger-expenses-2026-12.csv"');
  assert.ok(csv.text.endsWith("\r\n"));
  const rows = parseCsv(csv.text);
  const row = rows.find((cells) => cells[0] === hostile.id);
  assert.ok(row, "hostile row is present");
  assert.deepEqual(row, [hostile.id, hostile.title, hostile.merchant, "meals", "Engineering", "30.00", TODAY, "approved", "alice@example.test", ""]);
  assert.ok(rows.every((cells) => cells.length === 10), "every row has exactly 10 columns");
  expectError(await api("GET", "/api/expenses/export.csv?month=2026-13", { token: carol.token }), 400, "INVALID_MONTH");
  expectError(await api("GET", "/api/expenses/export.csv?month=12-2026", { token: carol.token }), 400, "INVALID_MONTH");
});

/** Minimal RFC 4180 parser for the export checks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else {
      field += ch;
    }
  }
  return rows;
}

// --------------------------------------------------------------------------
// Persistence
// --------------------------------------------------------------------------

test("persistence: users, expenses, comments and audit history survive a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clearledger-restart-"));
  const fixedNow = () => new Date(START.getTime());
  const listen = async (instance: ReturnType<typeof createServer>): Promise<string> => {
    await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(instance.address() as AddressInfo).port}`;
  };
  const close = (instance: ReturnType<typeof createServer>) =>
    new Promise<void>((resolve, reject) => instance.close((error) => (error ? reject(error) : resolve())));
  try {
    const first = createServer({ dataDir: dir, sessionSecret: SECRET, now: fixedNow });
    const firstBase = await listen(first);
    const reg = await api("POST", "/api/auth/register", {
      base: firstBase,
      body: { email: "persist@example.test", name: "Pat Persist", department: "Engineering", password: "PersistPass123!" },
    });
    assert.equal(reg.status, 201);
    const token = reg.json.token;
    const created = await api("POST", "/api/expenses", { base: firstBase, token, body: payload({ title: "Persisted expense", notes: "Line one\nLine two" }) });
    await api("POST", `/api/expenses/${created.json.id}/comments`, { base: firstBase, token, body: { body: "Persisted comment" } });
    await api("POST", `/api/expenses/${created.json.id}/submit`, { base: firstBase, token });
    const managerToken = (await login("bob@example.test", "ManagerPass123!", firstBase)).token;
    await api("POST", `/api/expenses/${created.json.id}/approve`, { base: firstBase, token: managerToken });
    const beforeRestart = (await api("GET", `/api/expenses/${created.json.id}`, { base: firstBase, token })).json;
    const listBefore = (await api("GET", "/api/expenses?limit=100", { base: firstBase, token: managerToken })).json;
    const budgetsBefore = (await api("GET", "/api/budgets", { base: firstBase, token })).json;
    await close(first);

    const storePath = path.join(dir, "store.json");
    assert.equal(fs.statSync(storePath).mode & 0o777, 0o600, "store.json is private to the owner");
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], "no temp files are left behind");
    assert.equal(fs.readFileSync(storePath, "utf8").includes("PersistPass123!"), false, "passwords are never stored in plaintext");

    const second = createServer({ dataDir: dir, sessionSecret: SECRET, now: fixedNow });
    const secondBase = await listen(second);
    try {
      const afterRestart = await api("GET", `/api/expenses/${created.json.id}`, { base: secondBase, token });
      assert.equal(afterRestart.status, 200, "a token signed with the same secret survives the restart");
      assert.deepEqual(afterRestart.json, beforeRestart);
      assert.equal(afterRestart.json.status, "approved");
      assert.deepEqual(afterRestart.json.comments.map((comment: any) => comment.body), ["Persisted comment"]);
      assert.deepEqual(afterRestart.json.auditLog.map((entry: any) => entry.action), ["created", "commented", "submitted", "approved"]);
      const relogin = await api("POST", "/api/auth/login", { base: secondBase, body: { email: "persist@example.test", password: "PersistPass123!" } });
      assert.equal(relogin.status, 200, "the registered account and its password hash persist");
      const managerAgain = (await login("bob@example.test", "ManagerPass123!", secondBase)).token;
      assert.deepEqual((await api("GET", "/api/expenses?limit=100", { base: secondBase, token: managerAgain })).json, listBefore);
      assert.deepEqual((await api("GET", "/api/budgets", { base: secondBase, token })).json, budgetsBefore);
    } finally {
      await close(second);
    }

    // A corrupt or incomplete store fails closed instead of being silently reseeded.
    fs.writeFileSync(storePath, "{not json");
    assert.throws(() => createServer({ dataDir: dir, sessionSecret: SECRET }), /not valid JSON/);
    fs.writeFileSync(storePath, JSON.stringify({ users: [] }));
    assert.throws(() => createServer({ dataDir: dir, sessionSecret: SECRET }), /missing required collections/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------
// Requirements intake compatibility
// --------------------------------------------------------------------------

test("requirements intake ingests PRD, API, DESIGN and tickets cleanly in free-text and auto modes", async () => {
  const tickets = JSON.parse(fs.readFileSync(path.join(DOCS_DIR, "tickets.json"), "utf8"));
  const ticketKeys: string[] = tickets.tickets.map((ticket: any) => ticket.key);
  assert.deepEqual(ticketKeys, ["CL-101", "CL-102", "CL-103", "CL-104", "CL-105", "CL-106", "CL-107", "CL-108"]);

  for (const mode of ["free-text", "auto"] as const) {
    // The workspace must live outside the repository.
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "clearledger-intake-"));
    try {
      const result = intakeRequirements(workspace, {
        mode,
        docs: [path.join(DOCS_DIR, "PRD.md"), path.join(DOCS_DIR, "API.md")],
        designs: [path.join(DOCS_DIR, "DESIGN.md")],
        ticketsFile: path.join(DOCS_DIR, "tickets.json"),
      });
      assert.deepEqual(result.warnings, [], `${mode}: no warnings`);
      assert.deepEqual(result.ingestedDocs, ["docs/PRD.md", "docs/API.md"]);
      assert.deepEqual(result.ingestedDesigns, ["designs/DESIGN.md"]);
      assert.equal(result.ingestedTicketCount, 8);
      assert.equal(result.filesIndexed, 3);
      assert.equal(result.taggedCount, 0, "the product docs carry no bench tags");
      assert.equal(result.freeTextCount, result.totalStatements);

      const byFile = new Map<string, number>();
      for (const statement of result.statements) byFile.set(statement.file, (byFile.get(statement.file) ?? 0) + 1);
      for (const file of ["docs/PRD.md", "docs/API.md", "designs/DESIGN.md", "tracker/all-tickets.json"]) {
        assert.ok((byFile.get(file) ?? 0) >= 40, `${mode}: ${file} contributes statements (got ${byFile.get(file) ?? 0})`);
      }
      for (const key of ticketKeys) {
        const ids = result.statements.filter((statement) => statement.id.startsWith(`${key} `)).map((statement) => statement.id);
        assert.deepEqual(ids, [`${key} AC-F1`, `${key} AC-F2`, `${key} AC-F3`, `${key} AC-F4`, `${key} AC-F5`, `${key} P1`], `${mode}: ${key}`);
      }
      assert.equal(new Set(result.statements.map((statement) => statement.id)).size, result.totalStatements, "statement IDs are unique");
      const redacted = result.statements.filter((statement) => statement.text.includes("[REDACTED"));
      assert.deepEqual(redacted.map((statement) => statement.id), [], "no product statement is mangled by secret redaction");

      const inventory = JSON.parse(fs.readFileSync(result.inventoryPath, "utf8"));
      assert.equal(inventory.statements.length, result.totalStatements);
      const tracker = JSON.parse(fs.readFileSync(path.join(workspace, "inputs", "tracker", "all-tickets.json"), "utf8"));
      assert.deepEqual(tracker.active_sprints, ["Sprint 14"]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }
});
