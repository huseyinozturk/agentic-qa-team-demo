import { randomBytes } from "node:crypto";
import {
  CATEGORIES,
  CATEGORY_CAPS,
  CATEGORY_LABELS,
  EXPENSE_WINDOW_DAYS,
  MAX_AMOUNT_CENTS,
  MAX_NOTES_LENGTH,
  MAX_RECEIPT_REF_LENGTH,
  MIN_AMOUNT_CENTS,
} from "./types.ts";
import type {
  DepartmentName,
  ExpenseCategory,
  ExpenseRecord,
  Role,
} from "./types.ts";

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

export function toUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function currentMonthKey(now: Date): string {
  return toUtcDateKey(now).slice(0, 7);
}

export function isValidDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

export function isValidMonthKey(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/** Shift a YYYY-MM-DD calendar key by a whole number of UTC days. */
export function addUtcDays(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return toUtcDateKey(shifted);
}

export interface DateWindowIssue {
  code: "INVALID_DATE" | "FUTURE_DATE_NOT_ALLOWED" | "EXPENSE_TOO_OLD";
  message: string;
}

/**
 * Expense dates must be real calendar days, no later than today (UTC), and no
 * earlier than 90 days before today (inclusive).
 */
export function checkExpenseDateWindow(expenseDate: unknown, now: Date): DateWindowIssue | null {
  if (!isValidDateKey(expenseDate)) {
    return {
      code: "INVALID_DATE",
      message: "Expense date must be a valid calendar date in YYYY-MM-DD format.",
    };
  }
  const today = toUtcDateKey(now);
  if (expenseDate > today) {
    return {
      code: "FUTURE_DATE_NOT_ALLOWED",
      message: "Expense date cannot be in the future.",
    };
  }
  const oldestAllowed = addUtcDays(today, -EXPENSE_WINDOW_DAYS);
  if (expenseDate < oldestAllowed) {
    return {
      code: "EXPENSE_TOO_OLD",
      message: `Expense date cannot be older than ${EXPENSE_WINDOW_DAYS} days.`,
    };
  }
  return null;
}

export function canReadExpense(
  user: { id: string; role: Role; department: DepartmentName },
  expense: ExpenseRecord,
): boolean {
  if (user.role === "finance") return true;
  if (expense.ownerId === user.id) return true;
  if (user.role === "manager" && expense.department === user.department) return true;
  return false;
}

export function formatUsd(amountCents: number): string {
  const negative = amountCents < 0;
  const absolute = Math.abs(amountCents);
  const whole = Math.floor(absolute / 100);
  const fraction = String(absolute % 100).padStart(2, "0");
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}$${grouped}.${fraction}`;
}

export function formatUsdPlain(amountCents: number): string {
  const negative = amountCents < 0;
  const absolute = Math.abs(amountCents);
  const whole = Math.floor(absolute / 100);
  const fraction = String(absolute % 100).padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/** Escape a single CSV field per RFC 4180. */
export function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export interface ExpenseFields {
  title: string;
  merchant: string;
  category: ExpenseCategory;
  amountCents: number;
  expenseDate: string;
  receiptRef: string | null;
  notes: string;
}

export interface ValidationFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type ValidationResult<T> = { ok: true; value: T } | ValidationFailure;

/**
 * Validate a complete expense payload (create or merged update). Amount and
 * currency errors take precedence, then field errors, then the date window,
 * then the per-category cap.
 */
export function validateExpenseFields(
  input: Record<string, unknown>,
  now: Date,
): ValidationResult<ExpenseFields> {
  const amountCents = input.amountCents;
  if (
    typeof amountCents !== "number" ||
    !Number.isInteger(amountCents) ||
    amountCents < MIN_AMOUNT_CENTS ||
    amountCents > MAX_AMOUNT_CENTS
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_AMOUNT",
      message: "Amount must be a whole number of cents between $0.01 and $10,000.00.",
    };
  }

  if (input.currency !== undefined && input.currency !== "USD") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_CURRENCY",
      message: "Only USD expenses are supported.",
    };
  }

  const fields: Record<string, string> = {};

  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title.length < 3 || title.length > 120) {
    fields.title = "Title must be between 3 and 120 characters.";
  }

  const merchant = typeof input.merchant === "string" ? input.merchant.trim() : "";
  if (merchant.length < 2 || merchant.length > 80) {
    fields.merchant = "Merchant must be between 2 and 80 characters.";
  }

  const category = input.category;
  if (
    typeof category !== "string" ||
    !(CATEGORIES as readonly string[]).includes(category)
  ) {
    fields.category = "Category must be meals, software, office, travel, or other.";
  }

  let notes = "";
  if (input.notes !== undefined && input.notes !== null) {
    if (typeof input.notes !== "string") {
      fields.notes = "Notes must be text.";
    } else if (input.notes.length > MAX_NOTES_LENGTH) {
      fields.notes = `Notes must be ${MAX_NOTES_LENGTH} characters or fewer.`;
    } else {
      notes = input.notes;
    }
  }

  let receiptRef: string | null = null;
  if (input.receiptRef !== undefined && input.receiptRef !== null && input.receiptRef !== "") {
    if (typeof input.receiptRef !== "string") {
      fields.receiptRef = "Receipt reference must be text.";
    } else {
      const trimmed = input.receiptRef.trim();
      if (trimmed.length > MAX_RECEIPT_REF_LENGTH) {
        fields.receiptRef = `Receipt reference must be ${MAX_RECEIPT_REF_LENGTH} characters or fewer.`;
      } else if (trimmed.length > 0) {
        receiptRef = trimmed;
      }
    }
  }

  if (Object.keys(fields).length > 0) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Please correct the highlighted fields.",
      details: { fields },
    };
  }

  const dateIssue = checkExpenseDateWindow(input.expenseDate, now);
  if (dateIssue) {
    return {
      ok: false,
      status: 400,
      code: dateIssue.code,
      message: dateIssue.message,
      details: { expenseDate: typeof input.expenseDate === "string" ? input.expenseDate : null },
    };
  }

  const typedCategory = category as ExpenseCategory;
  const capCents = CATEGORY_CAPS[typedCategory];
  if (amountCents > capCents) {
    return {
      ok: false,
      status: 400,
      code: "CATEGORY_CAP_EXCEEDED",
      message: `${CATEGORY_LABELS[typedCategory]} expenses are capped at ${formatUsd(capCents)} per expense.`,
      details: { category: typedCategory, capCents, amountCents },
    };
  }

  return {
    ok: true,
    value: {
      title,
      merchant,
      category: typedCategory,
      amountCents,
      expenseDate: input.expenseDate as string,
      receiptRef,
      notes,
    },
  };
}
