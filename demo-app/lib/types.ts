export type Role = "employee" | "manager" | "finance";

export type DepartmentName = "Engineering" | "Design" | "Operations";

export type ExpenseCategory = "meals" | "software" | "office" | "travel" | "other";

export type ExpenseStatus =
  | "draft"
  | "submitted"
  | "pending_finance"
  | "approved"
  | "rejected"
  | "reimbursed";

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  role: Role;
  department: DepartmentName;
  passwordSalt: string;
  passwordHash: string;
  createdAt: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  department: DepartmentName;
  createdAt: string;
}

export interface CommentRecord {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  actorId: string;
  actorName: string;
  action: string;
  detail: string;
}

export interface ExpenseRecord {
  id: string;
  title: string;
  merchant: string;
  category: ExpenseCategory;
  amountCents: number;
  currency: "USD";
  expenseDate: string;
  receiptRef: string | null;
  notes: string;
  department: DepartmentName;
  ownerId: string;
  ownerName: string;
  ownerEmail: string;
  status: ExpenseStatus;
  rejectionReason: string | null;
  reimbursedAt: string | null;
  reimbursementRef: string | null;
  createdAt: string;
  updatedAt: string;
  comments: CommentRecord[];
  auditLog: AuditEntry[];
}

export interface DepartmentRecord {
  name: DepartmentName;
  capCents: number;
}

export interface StoreData {
  version: number;
  departments: DepartmentRecord[];
  users: UserRecord[];
  expenses: ExpenseRecord[];
}

export const DEPARTMENTS: readonly DepartmentName[] = ["Engineering", "Design", "Operations"];

export const DEPARTMENT_CAPS: Record<DepartmentName, number> = {
  Engineering: 500_000,
  Design: 300_000,
  Operations: 400_000,
};

export const CATEGORIES: readonly ExpenseCategory[] = [
  "meals",
  "software",
  "office",
  "travel",
  "other",
];

export const CATEGORY_LABELS: Record<ExpenseCategory, string> = {
  meals: "Meals",
  software: "Software",
  office: "Office",
  travel: "Travel",
  other: "Other",
};

export const CATEGORY_CAPS: Record<ExpenseCategory, number> = {
  meals: 7_500,
  office: 30_000,
  software: 50_000,
  other: 100_000,
  travel: 250_000,
};

export const STATUSES: readonly ExpenseStatus[] = [
  "draft",
  "submitted",
  "pending_finance",
  "approved",
  "rejected",
  "reimbursed",
];

export const MIN_AMOUNT_CENTS = 1;
export const MAX_AMOUNT_CENTS = 1_000_000;
export const RECEIPT_THRESHOLD_CENTS = 5_000;
export const FINANCE_ESCALATION_THRESHOLD_CENTS = 100_000;
export const EXPENSE_WINDOW_DAYS = 90;

export const MAX_NOTES_LENGTH = 500;
export const MAX_RECEIPT_REF_LENGTH = 80;
export const MAX_REJECTION_REASON_LENGTH = 500;
export const MAX_COMMENT_LENGTH = 500;

export const SESSION_COOKIE_NAME = "cl_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
