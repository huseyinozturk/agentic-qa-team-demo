import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  hashPassword,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from "./lib/auth.ts";
import {
  canReadExpense,
  checkExpenseDateWindow,
  csvEscape,
  currentMonthKey,
  formatUsd,
  formatUsdPlain,
  isValidMonthKey,
  newId,
  validateExpenseFields,
} from "./lib/domain.ts";
import { Store } from "./lib/store.ts";
import {
  CATEGORIES,
  CATEGORY_CAPS,
  CATEGORY_LABELS,
  DEPARTMENT_CAPS,
  DEPARTMENTS,
  FINANCE_ESCALATION_THRESHOLD_CENTS,
  MAX_COMMENT_LENGTH,
  MAX_REJECTION_REASON_LENGTH,
  RECEIPT_THRESHOLD_CENTS,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  STATUSES,
} from "./lib/types.ts";
import type {
  CommentRecord,
  DepartmentName,
  ExpenseRecord,
  PublicUser,
  Role,
  UserRecord,
} from "./lib/types.ts";

const MAX_BODY_BYTES = 1024 * 1024;
// Oversized uploads are drained up to this size so the 413 reaches the client.
const MAX_DRAIN_BYTES = 32 * 1024 * 1024;
const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(BASE_DIR, "public");

export interface CreateServerOptions {
  dataDir?: string;
  sessionSecret?: string;
  now?: () => Date;
}

const STATIC_FILES: Record<string, { file: string; contentType: string }> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
};

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  const body: Record<string, unknown> = { error: code, message };
  if (details !== undefined) body.details = details;
  sendJson(res, status, body);
}

function sendNoContent(res: ServerResponse, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(204, { "Cache-Control": "no-store", ...extraHeaders });
  res.end();
}

function methodNotAllowed(res: ServerResponse, allowed: string[]): void {
  res.setHeader("Allow", allowed.join(", "));
  sendError(res, 405, "METHOD_NOT_ALLOWED", `Method not allowed. Allowed: ${allowed.join(", ")}.`);
}

type BodyFailure = {
  ok: false;
  status: number;
  code: string;
  message: string;
  /** Set when the upload was cut off; the connection must not be reused. */
  abort?: boolean;
};
type BodyResult = { ok: true; body: Record<string, unknown> } | BodyFailure;
type RawBodyResult = { ok: true; raw: Buffer } | BodyFailure;

const PAYLOAD_TOO_LARGE: BodyFailure = {
  ok: false,
  status: 413,
  code: "PAYLOAD_TOO_LARGE",
  message: "Request body exceeds the 1 MB limit.",
};

/**
 * Collect the request body up to MAX_BODY_BYTES. A larger body is read to its
 * end and discarded before the 413 is sent: answering mid-upload makes the
 * client see EPIPE/ECONNRESET instead of the 413, or reuse a keep-alive
 * socket that still carries unread bytes and reset its next request. Uploads
 * past MAX_DRAIN_BYTES are cut off and the connection is closed.
 */
function readRawBody(req: IncomingMessage): Promise<RawBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (result: RawBodyResult): void => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_DRAIN_BYTES) {
        settle({ ...PAYLOAD_TOO_LARGE, abort: true });
        return;
      }
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void =>
      settle(size > MAX_BODY_BYTES ? PAYLOAD_TOO_LARGE : { ok: true, raw: Buffer.concat(chunks) });
    const onError = (): void =>
      settle({
        ok: false,
        status: 400,
        code: "INVALID_JSON",
        message: "Request body could not be read.",
        abort: true,
      });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

async function readJsonBody(req: IncomingMessage): Promise<BodyResult> {
  const collected = await readRawBody(req);
  if (!collected.ok) return collected;

  const raw = collected.raw.toString("utf8").trim();
  if (!raw) return { ok: true, body: {} };

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_JSON",
        message: "Request body must be a JSON object.",
      };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      status: 400,
      code: "INVALID_JSON",
      message: "Request body is not valid JSON.",
    };
  }
}

/** Send a body-read failure; a cut-off upload also closes the connection. */
function sendBodyError(res: ServerResponse, failure: BodyFailure): void {
  if (failure.abort) res.setHeader("Connection", "close");
  sendError(res, failure.status, failure.code, failure.message);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!header) return result;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    const rawValue = part.slice(separator + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawValue);
    } catch {
      result[key] = rawValue;
    }
  }
  return result;
}

function bearerToken(req: IncomingMessage): string | null {
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.authorization ?? "");
  return match ? match[1] : null;
}

function cookieToken(req: IncomingMessage): string | null {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME] || null;
}

/**
 * The single credential that authenticates a request. An Authorization
 * header always wins: when one is sent, the cookie is ignored, so a
 * malformed, expired, or revoked bearer token is rejected instead of
 * silently falling back to a (possibly different user's) browser cookie.
 */
function presentedCredential(req: IncomingMessage): string | null {
  if (req.headers.authorization !== undefined) return bearerToken(req);
  return cookieToken(req);
}

/** Every token a request carries (header and cookie); logout revokes all of them. */
function allPresentedTokens(req: IncomingMessage): string[] {
  return [bearerToken(req), cookieToken(req)].filter((token): token is string => Boolean(token));
}

function buildSessionCookie(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
}

function buildClearedSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    department: user.department,
    createdAt: user.createdAt,
  };
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parsePort(value: string | undefined): number {
  if (value === undefined || value === "") return 3100;
  if (!/^\d+$/.test(value)) throw new Error(`Invalid PORT value: ${value}`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be between 0 and 65535: ${value}`);
  }
  return port;
}

export function createServer(opts: CreateServerOptions = {}): http.Server {
  const dataDir =
    opts.dataDir ??
    (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(BASE_DIR, ".data"));
  const sessionSecret =
    opts.sessionSecret ?? process.env.SESSION_SECRET ?? randomBytes(32).toString("hex");
  const now = opts.now ?? (() => new Date());

  const store = new Store({ dataDir, now });
  // Revoked token -> its expiry (epoch seconds). Only tokens that verify are
  // stored, and entries are pruned once the token would have expired anyway,
  // so anonymous logout calls cannot grow this map without bound.
  const revokedTokens = new Map<string, number>();
  // Used to spend the same scrypt work on unknown emails as on wrong passwords.
  let timingDigest: { salt: string; hash: string } | null = null;

  function pruneRevokedTokens(): void {
    const nowSeconds = Math.floor(now().getTime() / 1000);
    for (const [token, exp] of revokedTokens) {
      if (exp <= nowSeconds) revokedTokens.delete(token);
    }
  }

  function revokeToken(token: string): void {
    const payload = verifySessionToken(token, sessionSecret, now());
    if (!payload) return;
    pruneRevokedTokens();
    revokedTokens.set(token, payload.exp);
  }

  function authenticate(req: IncomingMessage): UserRecord | null {
    const token = presentedCredential(req);
    if (!token || revokedTokens.has(token)) return null;
    const payload = verifySessionToken(token, sessionSecret, now());
    if (!payload) return null;
    return store.data.users.find((candidate) => candidate.id === payload.sub) ?? null;
  }

  function findExpense(id: string): ExpenseRecord | undefined {
    return store.data.expenses.find((expense) => expense.id === id);
  }

  function ownerEmailFor(expense: ExpenseRecord): string {
    return (
      store.data.users.find((user) => user.id === expense.ownerId)?.email ?? expense.ownerEmail
    );
  }

  function pushAudit(
    expense: ExpenseRecord,
    actor: UserRecord,
    action: string,
    detail: string,
    at: string,
  ): void {
    expense.auditLog.push({
      id: newId("aud"),
      at,
      actorId: actor.id,
      actorName: actor.name,
      action,
      detail,
    });
  }

  function checkDepartmentBudget(
    expense: ExpenseRecord,
  ): { message: string; details: Record<string, unknown> } | null {
    const capCents =
      store.data.departments.find((department) => department.name === expense.department)
        ?.capCents ?? DEPARTMENT_CAPS[expense.department];
    const month = expense.expenseDate.slice(0, 7);
    const committedCents = store.data.expenses
      .filter(
        (candidate) =>
          candidate.department === expense.department &&
          candidate.expenseDate.slice(0, 7) === month &&
          (candidate.status === "approved" || candidate.status === "reimbursed"),
      )
      .reduce((sum, candidate) => sum + candidate.amountCents, 0);

    if (committedCents + expense.amountCents > capCents) {
      const remainingCents = capCents - committedCents;
      return {
        message: `Approving this expense would exceed the ${expense.department} budget for ${month}. Remaining budget is ${formatUsd(Math.max(remainingCents, 0))}.`,
        details: {
          department: expense.department,
          month,
          capCents,
          committedCents,
          remainingCents,
          amountCents: expense.amountCents,
        },
      };
    }
    return null;
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applySecurityHeaders(res);
    const method = req.method ?? "GET";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendError(res, 400, "BAD_REQUEST", "Invalid request URL.");
      return;
    }
    const pathname = url.pathname;

    // ---------- Static assets ----------
    if (pathname === "/favicon.ico") {
      if (method !== "GET" && method !== "HEAD") {
        methodNotAllowed(res, ["GET", "HEAD"]);
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }
    const staticEntry = STATIC_FILES[pathname];
    if (staticEntry) {
      if (method !== "GET" && method !== "HEAD") {
        methodNotAllowed(res, ["GET", "HEAD"]);
        return;
      }
      try {
        const content = await fs.promises.readFile(path.join(PUBLIC_DIR, staticEntry.file));
        res.writeHead(200, {
          "Content-Type": staticEntry.contentType,
          "Cache-Control": "no-cache",
          "Content-Length": content.length,
        });
        res.end(method === "HEAD" ? undefined : content);
      } catch {
        sendError(res, 404, "NOT_FOUND", "Static asset not found.");
      }
      return;
    }

    // ---------- Health ----------
    if (pathname === "/api/health") {
      if (method !== "GET") {
        methodNotAllowed(res, ["GET"]);
        return;
      }
      sendJson(res, 200, { ok: true, service: "clearledger" });
      return;
    }

    // ---------- Auth ----------
    if (pathname === "/api/auth/register") {
      if (method !== "POST") {
        methodNotAllowed(res, ["POST"]);
        return;
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendBodyError(res, parsed);
        return;
      }
      const body = parsed.body;
      const fields: Record<string, string> = {};

      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        fields.email = "Enter a valid email address.";
      }
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 2 || name.length > 80) {
        fields.name = "Name must be between 2 and 80 characters.";
      }
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length < 10) {
        fields.password = "Password must be at least 10 characters.";
      } else if (password.length > 200) {
        fields.password = "Password must be at most 200 characters.";
      }
      const department = typeof body.department === "string" ? body.department : "";
      if (!(DEPARTMENTS as readonly string[]).includes(department)) {
        fields.department = "Department must be Engineering, Design, or Operations.";
      }

      if (Object.keys(fields).length > 0) {
        sendError(res, 400, "VALIDATION_ERROR", "Please correct the highlighted fields.", {
          fields,
        });
        return;
      }
      if (store.data.users.some((user) => user.email === email)) {
        sendError(res, 409, "EMAIL_EXISTS", "An account with this email already exists.");
        return;
      }

      const { salt, hash } = hashPassword(password);
      const user: UserRecord = {
        id: newId("usr"),
        email,
        name,
        role: "employee",
        department: department as DepartmentName,
        passwordSalt: salt,
        passwordHash: hash,
        createdAt: now().toISOString(),
      };
      store.data.users.push(user);
      store.save();

      const token = signSessionToken(user.id, sessionSecret, now(), SESSION_TTL_SECONDS);
      sendJson(
        res,
        201,
        { token, user: toPublicUser(user) },
        { "Set-Cookie": buildSessionCookie(token) },
      );
      return;
    }

    if (pathname === "/api/auth/login") {
      if (method !== "POST") {
        methodNotAllowed(res, ["POST"]);
        return;
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendBodyError(res, parsed);
        return;
      }
      const email = typeof parsed.body.email === "string" ? parsed.body.email.trim().toLowerCase() : "";
      const password = typeof parsed.body.password === "string" ? parsed.body.password : "";
      const user = store.data.users.find((candidate) => candidate.email === email);
      if (!user) {
        // Same scrypt cost as a wrong password, so response timing does not
        // reveal which emails have accounts.
        timingDigest ??= hashPassword(randomBytes(16).toString("hex"));
        verifyPassword(password, timingDigest.salt, timingDigest.hash);
        sendError(res, 401, "INVALID_CREDENTIALS", "Invalid email or password.");
        return;
      }
      if (!verifyPassword(password, user.passwordSalt, user.passwordHash)) {
        sendError(res, 401, "INVALID_CREDENTIALS", "Invalid email or password.");
        return;
      }
      const token = signSessionToken(user.id, sessionSecret, now(), SESSION_TTL_SECONDS);
      sendJson(
        res,
        200,
        { token, user: toPublicUser(user) },
        { "Set-Cookie": buildSessionCookie(token) },
      );
      return;
    }

    if (pathname === "/api/auth/logout") {
      if (method !== "POST") {
        methodNotAllowed(res, ["POST"]);
        return;
      }
      for (const token of allPresentedTokens(req)) revokeToken(token);
      sendNoContent(res, { "Set-Cookie": buildClearedSessionCookie() });
      return;
    }

    if (pathname === "/api/auth/me") {
      if (method !== "GET") {
        methodNotAllowed(res, ["GET"]);
        return;
      }
      const user = authenticate(req);
      if (!user) {
        sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue.");
        return;
      }
      sendJson(res, 200, { user: toPublicUser(user) });
      return;
    }

    // ---------- CSV export (declared before /api/expenses/:id) ----------
    if (pathname === "/api/expenses/export.csv") {
      if (method !== "GET") {
        methodNotAllowed(res, ["GET"]);
        return;
      }
      const user = authenticate(req);
      if (!user) {
        sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue.");
        return;
      }
      if (user.role !== "finance") {
        sendError(res, 403, "FORBIDDEN", "Only Finance users can export expense data.");
        return;
      }
      const monthParam = url.searchParams.get("month");
      let month: string | null = null;
      if (monthParam !== null && monthParam !== "") {
        if (!isValidMonthKey(monthParam)) {
          sendError(res, 400, "INVALID_MONTH", "Month must use the YYYY-MM format.");
          return;
        }
        month = monthParam;
      }

      const rows = store.data.expenses
        .filter(
          (expense) =>
            (expense.status === "approved" || expense.status === "reimbursed") &&
            (!month || expense.expenseDate.slice(0, 7) === month),
        )
        .slice()
        .sort(
          (a, b) =>
            a.expenseDate.localeCompare(b.expenseDate) ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id),
        );

      const header = [
        "id",
        "title",
        "merchant",
        "category",
        "department",
        "amount_usd",
        "expense_date",
        "status",
        "owner_email",
        "reimbursement_ref",
      ];
      const lines = [
        header,
        ...rows.map((expense) => [
          expense.id,
          expense.title,
          expense.merchant,
          expense.category,
          expense.department,
          formatUsdPlain(expense.amountCents),
          expense.expenseDate,
          expense.status,
          ownerEmailFor(expense),
          expense.reimbursementRef ?? "",
        ]),
      ].map((columns) => columns.map(csvEscape).join(","));
      const csv = `${lines.join("\r\n")}\r\n`;

      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="clearledger-expenses-${month ?? "all"}.csv"`,
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(csv),
      });
      res.end(csv);
      return;
    }

    // ---------- Expense collection ----------
    if (pathname === "/api/expenses") {
      if (method !== "GET" && method !== "POST") {
        methodNotAllowed(res, ["GET", "POST"]);
        return;
      }
      const user = authenticate(req);
      if (!user) {
        sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue.");
        return;
      }

      if (method === "GET") {
        const pageRaw = url.searchParams.get("page");
        const limitRaw = url.searchParams.get("limit");
        let page = 1;
        let limit = 20;

        if (pageRaw !== null && pageRaw !== "") {
          if (!/^\d+$/.test(pageRaw)) {
            sendError(res, 400, "INVALID_PAGINATION", "page must be an integer of at least 1.");
            return;
          }
          page = Number(pageRaw);
          if (!Number.isSafeInteger(page) || page < 1) {
            sendError(res, 400, "INVALID_PAGINATION", "page must be an integer of at least 1.");
            return;
          }
        }
        if (limitRaw !== null && limitRaw !== "") {
          if (!/^\d+$/.test(limitRaw)) {
            sendError(res, 400, "INVALID_PAGINATION", "limit must be an integer between 1 and 100.");
            return;
          }
          limit = Number(limitRaw);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
            sendError(res, 400, "INVALID_PAGINATION", "limit must be an integer between 1 and 100.");
            return;
          }
        }

        for (const amountParam of ["minAmountCents", "maxAmountCents"]) {
          const raw = url.searchParams.get(amountParam);
          if (raw !== null && raw !== "" && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
            sendError(res, 400, "VALIDATION_ERROR", `${amountParam} must be a non-negative integer.`, {
              fields: { [amountParam]: "Must be a non-negative integer number of cents." },
            });
            return;
          }
        }

        const statusFilter = url.searchParams.get("status");
        if (statusFilter && !(STATUSES as readonly string[]).includes(statusFilter)) {
          sendError(res, 400, "VALIDATION_ERROR", "Unknown status filter.", {
            fields: { status: `Status must be one of: ${STATUSES.join(", ")}.` },
          });
          return;
        }
        const categoryFilter = url.searchParams.get("category");
        if (categoryFilter && !(CATEGORIES as readonly string[]).includes(categoryFilter)) {
          sendError(res, 400, "VALIDATION_ERROR", "Unknown category filter.", {
            fields: { category: `Category must be one of: ${CATEGORIES.join(", ")}.` },
          });
          return;
        }
        const departmentFilter = url.searchParams.get("department");
        if (departmentFilter && !(DEPARTMENTS as readonly string[]).includes(departmentFilter)) {
          sendError(res, 400, "VALIDATION_ERROR", "Unknown department filter.", {
            fields: { department: `Department must be one of: ${DEPARTMENTS.join(", ")}.` },
          });
          return;
        }

        const minRaw = url.searchParams.get("minAmountCents");
        const maxRaw = url.searchParams.get("maxAmountCents");
        const minAmountCents = minRaw !== null && minRaw !== "" ? Number(minRaw) : null;
        const maxAmountCents = maxRaw !== null && maxRaw !== "" ? Number(maxRaw) : null;
        if (minAmountCents !== null && maxAmountCents !== null && minAmountCents > maxAmountCents) {
          sendError(
            res,
            400,
            "VALIDATION_ERROR",
            "minAmountCents must be less than or equal to maxAmountCents.",
            { fields: { minAmountCents: "Must be less than or equal to maxAmountCents." } },
          );
          return;
        }

        const search = (url.searchParams.get("search") ?? "").trim().toLowerCase();

        const filtered = store.data.expenses
          .filter((expense) => canReadExpense(user, expense))
          .filter((expense) => !statusFilter || expense.status === statusFilter)
          .filter((expense) => !categoryFilter || expense.category === categoryFilter)
          .filter((expense) => !departmentFilter || expense.department === departmentFilter)
          .filter((expense) => minAmountCents === null || expense.amountCents >= minAmountCents)
          .filter((expense) => maxAmountCents === null || expense.amountCents <= maxAmountCents)
          .filter(
            (expense) =>
              !search ||
              expense.title.toLowerCase().includes(search) ||
              expense.merchant.toLowerCase().includes(search),
          )
          .sort(
            (a, b) =>
              b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
          );

        const total = filtered.length;
        const start = (page - 1) * limit;
        const items = filtered.slice(start, start + limit);
        sendJson(res, 200, { items, total, page, limit });
        return;
      }

      // POST /api/expenses
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendBodyError(res, parsed);
        return;
      }
      const validation = validateExpenseFields(parsed.body, now());
      if (!validation.ok) {
        sendError(res, validation.status, validation.code, validation.message, validation.details);
        return;
      }
      const timestamp = now().toISOString();
      const expense: ExpenseRecord = {
        id: newId("exp"),
        ...validation.value,
        currency: "USD",
        department: user.department,
        ownerId: user.id,
        ownerName: user.name,
        ownerEmail: user.email,
        status: "draft",
        rejectionReason: null,
        reimbursedAt: null,
        reimbursementRef: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        comments: [],
        auditLog: [],
      };
      pushAudit(expense, user, "created", "Draft expense created.", timestamp);
      store.data.expenses.push(expense);
      store.save();
      sendJson(res, 201, expense);
      return;
    }

    // ---------- Budgets ----------
    if (pathname === "/api/budgets") {
      if (method !== "GET") {
        methodNotAllowed(res, ["GET"]);
        return;
      }
      const user = authenticate(req);
      if (!user) {
        sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue.");
        return;
      }
      const monthParam = url.searchParams.get("month");
      const month =
        monthParam === null || monthParam === "" ? currentMonthKey(now()) : monthParam;
      if (!isValidMonthKey(month)) {
        sendError(res, 400, "INVALID_MONTH", "Month must use the YYYY-MM format.");
        return;
      }
      const budgets = DEPARTMENTS.map((department) => {
        const capCents =
          store.data.departments.find((candidate) => candidate.name === department)?.capCents ??
          DEPARTMENT_CAPS[department];
        let committedCents = 0;
        let pendingCents = 0;
        for (const expense of store.data.expenses) {
          if (expense.department !== department) continue;
          if (expense.expenseDate.slice(0, 7) !== month) continue;
          if (expense.status === "approved" || expense.status === "reimbursed") {
            committedCents += expense.amountCents;
          } else if (expense.status === "submitted" || expense.status === "pending_finance") {
            pendingCents += expense.amountCents;
          }
        }
        return {
          department,
          month,
          capCents,
          committedCents,
          pendingCents,
          remainingCents: capCents - committedCents,
        };
      });
      sendJson(res, 200, { month, budgets });
      return;
    }

    // ---------- Expense item actions ----------
    const actionMatch = /^\/api\/expenses\/([^/]+)\/(submit|withdraw|reopen|approve|reject|reimburse|comments)$/.exec(
      pathname,
    );
    if (actionMatch) {
      if (method !== "POST") {
        methodNotAllowed(res, ["POST"]);
        return;
      }
      const user = authenticate(req);
      if (!user) {
        sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue.");
        return;
      }
      const expenseId = safeDecode(actionMatch[1]);
      if (!expenseId) {
        sendError(res, 400, "BAD_REQUEST", "Invalid expense identifier.");
        return;
      }
      const action = actionMatch[2];
      const expense = findExpense(expenseId);
      if (!expense) {
        sendError(res, 404, "NOT_FOUND", "Expense not found.");
        return;
      }
      // Read access is checked before any state rule, so a caller who cannot
      // see the expense gets 403 and never learns its status from a 409.
      if (!canReadExpense(user, expense)) {
        sendError(res, 403, "FORBIDDEN", "You do not have access to this expense.");
        return;
      }

      if (action === "submit") {
        if (expense.ownerId !== user.id) {
          sendError(res, 403, "FORBIDDEN", "Only the expense owner can submit this expense.");
          return;
        }
        if (expense.status !== "draft") {
          sendError(res, 409, "INVALID_STATE", "Only draft expenses can be submitted.");
          return;
        }
        const dateIssue = checkExpenseDateWindow(expense.expenseDate, now());
        if (dateIssue) {
          sendError(res, 400, dateIssue.code, dateIssue.message, {
            expenseDate: expense.expenseDate,
          });
          return;
        }
        const capCents = CATEGORY_CAPS[expense.category];
        if (expense.amountCents > capCents) {
          sendError(
            res,
            400,
            "CATEGORY_CAP_EXCEEDED",
            `${CATEGORY_LABELS[expense.category]} expenses are capped at ${formatUsd(capCents)} per expense.`,
            { category: expense.category, capCents, amountCents: expense.amountCents },
          );
          return;
        }
        if (
          expense.amountCents >= RECEIPT_THRESHOLD_CENTS &&
          !(expense.receiptRef && expense.receiptRef.trim().length > 0)
        ) {
          sendError(
            res,
            400,
            "RECEIPT_REQUIRED",
            "A receipt reference is required to submit expenses of $50.00 or more.",
            { amountCents: expense.amountCents, thresholdCents: RECEIPT_THRESHOLD_CENTS },
          );
          return;
        }
        const timestamp = now().toISOString();
        expense.status = "submitted";
        expense.updatedAt = timestamp;
        pushAudit(expense, user, "submitted", "Submitted for manager approval.", timestamp);
        store.save();
        sendJson(res, 200, expense);
        return;
      }

      if (action === "withdraw") {
        if (expense.ownerId !== user.id) {
          sendError(res, 403, "FORBIDDEN", "Only the expense owner can withdraw this expense.");
          return;
        }
        if (expense.status !== "submitted") {
          sendError(res, 409, "INVALID_STATE", "Only submitted expenses can be withdrawn.");
          return;
        }
        const timestamp = now().toISOString();
        expense.status = "draft";
        expense.updatedAt = timestamp;
        pushAudit(expense, user, "withdrawn", "Withdrawn back to draft.", timestamp);
        store.save();
        sendJson(res, 200, expense);
        return;
      }

      if (action === "reopen") {
        if (expense.ownerId !== user.id) {
          sendError(res, 403, "FORBIDDEN", "Only the expense owner can reopen this expense.");
          return;
        }
        if (expense.status !== "rejected") {
          sendError(res, 409, "INVALID_STATE", "Only rejected expenses can be reopened.");
          return;
        }
        const timestamp = now().toISOString();
        expense.status = "draft";
        expense.rejectionReason = null;
        expense.updatedAt = timestamp;
        pushAudit(expense, user, "reopened", "Reopened for editing as a draft.", timestamp);
        store.save();
        sendJson(res, 200, expense);
        return;
      }

      if (action === "approve") {
        if (expense.status !== "submitted" && expense.status !== "pending_finance") {
          sendError(
            res,
            409,
            "INVALID_STATE",
            "Only submitted or pending-finance expenses can be approved.",
          );
          return;
        }
        if (expense.ownerId === user.id) {
          sendError(res, 403, "SELF_APPROVAL_FORBIDDEN", "You cannot approve your own expense.");
          return;
        }
        const timestamp = now().toISOString();
        if (expense.status === "submitted") {
          if (user.role !== "manager" || user.department !== expense.department) {
            sendError(
              res,
              403,
              "FORBIDDEN",
              "Only a manager in the same department can approve this expense.",
            );
            return;
          }
          if (expense.amountCents > FINANCE_ESCALATION_THRESHOLD_CENTS) {
            expense.status = "pending_finance";
            expense.updatedAt = timestamp;
            pushAudit(
              expense,
              user,
              "escalated",
              "Manager approved and sent the expense to Finance for final approval.",
              timestamp,
            );
            store.save();
            sendJson(res, 200, expense);
            return;
          }
          const budgetIssue = checkDepartmentBudget(expense);
          if (budgetIssue) {
            sendError(res, 409, "BUDGET_EXCEEDED", budgetIssue.message, budgetIssue.details);
            return;
          }
          expense.status = "approved";
          expense.updatedAt = timestamp;
          pushAudit(expense, user, "approved", "Approved by manager.", timestamp);
          store.save();
          sendJson(res, 200, expense);
          return;
        }

        // pending_finance -> finance final approval
        if (user.role !== "finance") {
          sendError(
            res,
            403,
            "FORBIDDEN",
            "Only Finance users can give final approval to escalated expenses.",
          );
          return;
        }
        const budgetIssue = checkDepartmentBudget(expense);
        if (budgetIssue) {
          sendError(res, 409, "BUDGET_EXCEEDED", budgetIssue.message, budgetIssue.details);
          return;
        }
        expense.status = "approved";
        expense.updatedAt = timestamp;
        pushAudit(expense, user, "approved", "Final approval granted by Finance.", timestamp);
        store.save();
        sendJson(res, 200, expense);
        return;
      }

      if (action === "reject") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendBodyError(res, parsed);
          return;
        }
        if (expense.status !== "submitted" && expense.status !== "pending_finance") {
          sendError(
            res,
            409,
            "INVALID_STATE",
            "Only submitted or pending-finance expenses can be rejected.",
          );
          return;
        }
        if (expense.ownerId === user.id) {
          sendError(res, 403, "FORBIDDEN", "You cannot reject your own expense.");
          return;
        }
        if (expense.status === "submitted") {
          if (user.role !== "manager" || user.department !== expense.department) {
            sendError(
              res,
              403,
              "FORBIDDEN",
              "Only a manager in the same department can reject this expense.",
            );
            return;
          }
        } else if (user.role !== "finance") {
          sendError(
            res,
            403,
            "FORBIDDEN",
            "Only Finance users can reject escalated expenses.",
          );
          return;
        }
        const rawReason = parsed.body.reason;
        const reason = typeof rawReason === "string" ? rawReason.trim() : "";
        if (reason.length < 10) {
          sendError(
            res,
            400,
            "REJECTION_REASON_TOO_SHORT",
            "A rejection reason of at least 10 characters is required.",
          );
          return;
        }
        if (reason.length > MAX_REJECTION_REASON_LENGTH) {
          sendError(
            res,
            400,
            "VALIDATION_ERROR",
            `Rejection reason must be ${MAX_REJECTION_REASON_LENGTH} characters or fewer.`,
            { fields: { reason: `Maximum ${MAX_REJECTION_REASON_LENGTH} characters.` } },
          );
          return;
        }
        const timestamp = now().toISOString();
        expense.status = "rejected";
        expense.rejectionReason = reason;
        expense.updatedAt = timestamp;
        pushAudit(expense, user, "rejected", `Rejected: ${reason}`, timestamp);
        store.save();
        sendJson(res, 200, expense);
        return;
      }

      if (action === "reimburse") {
        if (user.role !== "finance") {
          sendError(res, 403, "FORBIDDEN", "Only Finance users can mark expenses as reimbursed.");
          return;
        }
        if (expense.status !== "approved") {
          sendError(res, 409, "INVALID_STATE", "Only approved expenses can be reimbursed.");
          return;
        }
        const timestamp = now().toISOString();
        expense.status = "reimbursed";
        expense.reimbursedAt = timestamp;
        expense.reimbursementRef = `REIMB-${expense.id}`;
        expense.updatedAt = timestamp;
        pushAudit(
          expense,
          user,
          "reimbursed",
          `Reimbursement issued with reference ${expense.reimbursementRef}.`,
          timestamp,
        );
        store.save();
        sendJson(res, 200, expense);
        return;
      }

      if (action === "comments") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendBodyError(res, parsed);
          return;
        }
        const rawBody = parsed.body.body;
        const commentBody = typeof rawBody === "string" ? rawBody.trim() : "";
        if (commentBody.length < 1 || commentBody.length > MAX_COMMENT_LENGTH) {
          sendError(
            res,
            400,
            "VALIDATION_ERROR",
            `Comment must be between 1 and ${MAX_COMMENT_LENGTH} characters.`,
            { fields: { body: `Comment must be between 1 and ${MAX_COMMENT_LENGTH} characters.` } },
          );
          return;
        }
        const timestamp = now().toISOString();
        const comment: CommentRecord = {
          id: newId("cmt"),
          authorId: user.id,
          authorName: user.name,
          body: commentBody,
          createdAt: timestamp,
        };
        expense.comments.push(comment);
        expense.updatedAt = timestamp;
        pushAudit(expense, user, "commented", "Comment added.", timestamp);
        store.save();
        sendJson(res, 201, { comment });
        return;
      }
    }

    // ---------- Expense detail ----------
    const detailMatch = /^\/api\/expenses\/([^/]+)$/.exec(pathname);
    if (detailMatch) {
      if (method !== "GET" && method !== "PATCH" && method !== "DELETE") {
        methodNotAllowed(res, ["GET", "PATCH", "DELETE"]);
        return;
      }
      const user = authenticate(req);
      if (!user) {
        sendError(res, 401, "UNAUTHENTICATED", "Sign in to continue.");
        return;
      }
      const expenseId = safeDecode(detailMatch[1]);
      if (!expenseId) {
        sendError(res, 400, "BAD_REQUEST", "Invalid expense identifier.");
        return;
      }
      const expense = findExpense(expenseId);
      if (!expense) {
        sendError(res, 404, "NOT_FOUND", "Expense not found.");
        return;
      }

      if (method === "GET") {
        if (!canReadExpense(user, expense)) {
          sendError(res, 403, "FORBIDDEN", "You do not have access to this expense.");
          return;
        }
        sendJson(res, 200, expense);
        return;
      }

      if (method === "PATCH") {
        if (expense.ownerId !== user.id) {
          sendError(res, 403, "FORBIDDEN", "Only the expense owner can edit this expense.");
          return;
        }
        if (expense.status !== "draft") {
          sendError(res, 409, "INVALID_STATE", "Only draft expenses can be edited.");
          return;
        }
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendBodyError(res, parsed);
          return;
        }
        const body = parsed.body;
        const currencyProvided = Object.prototype.hasOwnProperty.call(body, "currency");
        const updatableKeys = [
          "title",
          "merchant",
          "category",
          "amountCents",
          "expenseDate",
          "receiptRef",
          "notes",
        ] as const;
        const providedKeys = updatableKeys.filter((key) =>
          Object.prototype.hasOwnProperty.call(body, key),
        );
        if (providedKeys.length === 0) {
          if (currencyProvided && body.currency !== "USD") {
            sendError(res, 400, "INVALID_CURRENCY", "Only USD expenses are supported.");
            return;
          }
          sendError(res, 400, "VALIDATION_ERROR", "No updatable fields were provided.");
          return;
        }
        // The merged record goes through the same validator as POST, so the
        // error precedence (INVALID_AMOUNT before INVALID_CURRENCY, and so on)
        // is identical for create and update.
        const merged: Record<string, unknown> = {
          title: expense.title,
          merchant: expense.merchant,
          category: expense.category,
          amountCents: expense.amountCents,
          expenseDate: expense.expenseDate,
          receiptRef: expense.receiptRef,
          notes: expense.notes,
          currency: currencyProvided ? body.currency : "USD",
        };
        for (const key of providedKeys) {
          merged[key] = body[key];
        }
        const validation = validateExpenseFields(merged, now());
        if (!validation.ok) {
          sendError(res, validation.status, validation.code, validation.message, validation.details);
          return;
        }
        expense.title = validation.value.title;
        expense.merchant = validation.value.merchant;
        expense.category = validation.value.category;
        expense.amountCents = validation.value.amountCents;
        expense.expenseDate = validation.value.expenseDate;
        expense.receiptRef = validation.value.receiptRef;
        expense.notes = validation.value.notes;
        const timestamp = now().toISOString();
        expense.updatedAt = timestamp;
        pushAudit(
          expense,
          user,
          "updated",
          `Updated fields: ${providedKeys.join(", ")}.`,
          timestamp,
        );
        store.save();
        sendJson(res, 200, expense);
        return;
      }

      // DELETE /api/expenses/:id
      if (expense.ownerId !== user.id) {
        sendError(res, 403, "FORBIDDEN", "Only the expense owner can delete this expense.");
        return;
      }
      if (expense.status !== "draft") {
        sendError(res, 409, "INVALID_STATE", "Only draft expenses can be deleted.");
        return;
      }
      const index = store.data.expenses.findIndex((candidate) => candidate.id === expense.id);
      store.data.expenses.splice(index, 1);
      store.save();
      sendNoContent(res);
      return;
    }

    sendError(res, 404, "NOT_FOUND", "Route not found.");
  }

  return http.createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      console.error("ClearLedger request error:", error);
      if (!res.headersSent) {
        sendError(res, 500, "INTERNAL_ERROR", "An unexpected server error occurred.");
      } else {
        res.end();
      }
    });
  });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const host = process.env.HOST || "127.0.0.1";
    const port = parsePort(process.env.PORT);
    const server = createServer();
    server.on("error", (error: Error) => {
      console.error(`ClearLedger failed to start: ${error.message}`);
      process.exitCode = 1;
    });
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = address && typeof address === "object" ? address.port : port;
      console.log("ClearLedger listening on " + "http://" + host + ":" + actualPort);
    });
    const shutdown = (): void => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(1), 3000).unref();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (error) {
    console.error(`ClearLedger failed to start: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
