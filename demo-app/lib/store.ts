import fs from "node:fs";
import path from "node:path";
import { hashPassword } from "./auth.ts";
import { addUtcDays, newId, toUtcDateKey } from "./domain.ts";
import { DEPARTMENT_CAPS, DEPARTMENTS } from "./types.ts";
import type {
  AuditEntry,
  DepartmentName,
  ExpenseCategory,
  ExpenseRecord,
  ExpenseStatus,
  StoreData,
  UserRecord,
} from "./types.ts";

export interface StoreOptions {
  dataDir: string;
  now: () => Date;
}

/**
 * JSON-file backed store with atomic writes. Data lives in DATA_DIR/store.json
 * and is seeded automatically the first time the application starts.
 */
export class Store {
  readonly dataDir: string;
  readonly storePath: string;
  data: StoreData;
  private writeCounter = 0;

  constructor(options: StoreOptions) {
    this.dataDir = options.dataDir;
    this.storePath = path.join(this.dataDir, "store.json");
    fs.mkdirSync(this.dataDir, { recursive: true });

    if (fs.existsSync(this.storePath)) {
      const raw = fs.readFileSync(this.storePath, "utf8");
      let parsed: StoreData;
      try {
        parsed = JSON.parse(raw) as StoreData;
      } catch {
        throw new Error(`Store file is not valid JSON: ${this.storePath}`);
      }
      if (
        !parsed ||
        !Array.isArray(parsed.departments) ||
        !Array.isArray(parsed.users) ||
        !Array.isArray(parsed.expenses)
      ) {
        throw new Error(`Store file is missing required collections: ${this.storePath}`);
      }
      this.data = parsed;
    } else {
      this.data = buildSeedData(options.now());
      this.save();
    }
  }

  /** Persist the store atomically by writing a temp file and renaming it into place. */
  save(): void {
    const tempPath = `${this.storePath}.${process.pid}.${++this.writeCounter}.tmp`;
    const serialized = `${JSON.stringify(this.data, null, 2)}\n`;
    fs.writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, this.storePath);
  }
}

function isoHoursAgo(now: Date, hours: number): string {
  return new Date(now.getTime() - hours * 3_600_000).toISOString();
}

/** Pick a date N days ago, clamped to the first day of the current UTC month. */
function seedDateKey(now: Date, daysBack: number): string {
  const today = toUtcDateKey(now);
  const monthStart = `${today.slice(0, 7)}-01`;
  const candidate = addUtcDays(today, -daysBack);
  return candidate < monthStart ? monthStart : candidate;
}

function auditEntry(
  at: string,
  actor: UserRecord,
  action: string,
  detail: string,
): AuditEntry {
  return {
    id: newId("aud"),
    at,
    actorId: actor.id,
    actorName: actor.name,
    action,
    detail,
  };
}

interface SeedExpenseInput {
  id?: string;
  owner: UserRecord;
  title: string;
  merchant: string;
  category: ExpenseCategory;
  amountCents: number;
  expenseDate: string;
  receiptRef: string | null;
  notes: string;
  status: ExpenseStatus;
  createdAt: string;
  updatedAt: string;
  auditLog: AuditEntry[];
  reimbursedAt?: string | null;
  reimbursementRef?: string | null;
}

function seedExpense(input: SeedExpenseInput): ExpenseRecord {
  return {
    id: input.id ?? newId("exp"),
    title: input.title,
    merchant: input.merchant,
    category: input.category,
    amountCents: input.amountCents,
    currency: "USD",
    expenseDate: input.expenseDate,
    receiptRef: input.receiptRef,
    notes: input.notes,
    department: input.owner.department,
    ownerId: input.owner.id,
    ownerName: input.owner.name,
    ownerEmail: input.owner.email,
    status: input.status,
    rejectionReason: null,
    reimbursedAt: input.reimbursedAt ?? null,
    reimbursementRef: input.reimbursementRef ?? null,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    comments: [],
    auditLog: input.auditLog,
  };
}

function buildSeedUser(
  email: string,
  password: string,
  name: string,
  role: UserRecord["role"],
  department: DepartmentName,
  createdAt: string,
): UserRecord {
  const { salt, hash } = hashPassword(password);
  return {
    id: newId("usr"),
    email,
    name,
    role,
    department,
    passwordSalt: salt,
    passwordHash: hash,
    createdAt,
  };
}

export function buildSeedData(now: Date): StoreData {
  const createdAt = isoHoursAgo(now, 24 * 120);

  const alice = buildSeedUser(
    "alice@example.test",
    "EmployeePass123!",
    "Alice Chen",
    "employee",
    "Engineering",
    createdAt,
  );
  const bob = buildSeedUser(
    "bob@example.test",
    "ManagerPass123!",
    "Bob Patel",
    "manager",
    "Engineering",
    createdAt,
  );
  const carol = buildSeedUser(
    "carol@example.test",
    "FinancePass123!",
    "Carol Rivera",
    "finance",
    "Operations",
    createdAt,
  );
  const noah = buildSeedUser(
    "noah@example.test",
    "EngineeringPass123!",
    "Noah Bennett",
    "manager",
    "Engineering",
    createdAt,
  );
  const nadia = buildSeedUser(
    "nadia@example.test",
    "OperationsPass123!",
    "Nadia Haddad",
    "manager",
    "Operations",
    createdAt,
  );

  const expenses: ExpenseRecord[] = [];

  // 1. Draft owned by Alice (today, no receipt yet).
  {
    const created = isoHoursAgo(now, 2);
    expenses.push(
      seedExpense({
        owner: alice,
        title: "Client lunch with Harbor Studio",
        merchant: "Green Bowl Kitchen",
        category: "meals",
        amountCents: 4_280,
        expenseDate: seedDateKey(now, 0),
        receiptRef: null,
        notes: "Lunch with the Harbor Studio team to review the Q1 roadmap.",
        status: "draft",
        createdAt: created,
        updatedAt: created,
        auditLog: [auditEntry(created, alice, "created", "Draft expense created.")],
      }),
    );
  }

  // 2. Submitted expense waiting for Bob.
  {
    const created = isoHoursAgo(now, 26);
    const submitted = isoHoursAgo(now, 20);
    expenses.push(
      seedExpense({
        owner: alice,
        title: "Cloud staging environments",
        merchant: "Northwind Cloud",
        category: "software",
        amountCents: 49_900,
        expenseDate: seedDateKey(now, 1),
        receiptRef: "RCPT-2041",
        notes: "Monthly staging and preview environment usage.",
        status: "submitted",
        createdAt: created,
        updatedAt: submitted,
        auditLog: [
          auditEntry(created, alice, "created", "Draft expense created."),
          auditEntry(submitted, alice, "submitted", "Submitted for manager approval."),
        ],
      }),
    );
  }

  // 3. Escalated expense waiting for Finance.
  {
    const created = isoHoursAgo(now, 72);
    const submitted = isoHoursAgo(now, 70);
    const escalated = isoHoursAgo(now, 48);
    expenses.push(
      seedExpense({
        owner: alice,
        title: "Q4 product summit travel",
        merchant: "Metro Rail & Hotel",
        category: "travel",
        amountCents: 145_000,
        expenseDate: seedDateKey(now, 2),
        receiptRef: "RCPT-1907",
        notes: "Round-trip rail fare and two nights near the conference venue.",
        status: "pending_finance",
        createdAt: created,
        updatedAt: escalated,
        auditLog: [
          auditEntry(created, alice, "created", "Draft expense created."),
          auditEntry(submitted, alice, "submitted", "Submitted for manager approval."),
          auditEntry(
            escalated,
            bob,
            "escalated",
            "Manager approved and sent the expense to Finance for final approval.",
          ),
        ],
      }),
    );
  }

  // 4. Approved expense ready for reimbursement.
  {
    const created = isoHoursAgo(now, 96);
    const submitted = isoHoursAgo(now, 95);
    const approved = isoHoursAgo(now, 50);
    expenses.push(
      seedExpense({
        owner: alice,
        title: "Ergonomic keyboard",
        merchant: "DeskWorks Supply",
        category: "office",
        amountCents: 18_900,
        expenseDate: seedDateKey(now, 3),
        receiptRef: "RCPT-2012",
        notes: "Split ergonomic keyboard recommended after desk setup review.",
        status: "approved",
        createdAt: created,
        updatedAt: approved,
        auditLog: [
          auditEntry(created, alice, "created", "Draft expense created."),
          auditEntry(submitted, alice, "submitted", "Submitted for manager approval."),
          auditEntry(approved, bob, "approved", "Approved by manager."),
        ],
      }),
    );
  }

  // 5. Reimbursed expense so the audit trail and CSV export show a complete record.
  {
    const created = isoHoursAgo(now, 120);
    const submitted = isoHoursAgo(now, 119);
    const approved = isoHoursAgo(now, 92);
    const reimbursed = isoHoursAgo(now, 70);
    const id = newId("exp");
    expenses.push(
      seedExpense({
        id,
        owner: alice,
        title: "Team offsite snacks",
        merchant: "Corner Market",
        category: "meals",
        amountCents: 6_425,
        expenseDate: seedDateKey(now, 4),
        receiptRef: "RCPT-1877",
        notes: "Snacks and drinks for the Friday planning session.",
        status: "reimbursed",
        createdAt: created,
        updatedAt: reimbursed,
        reimbursedAt: reimbursed,
        reimbursementRef: `REIMB-${id}`,
        auditLog: [
          auditEntry(created, alice, "created", "Draft expense created."),
          auditEntry(submitted, alice, "submitted", "Submitted for manager approval."),
          auditEntry(approved, bob, "approved", "Approved by manager."),
          auditEntry(
            reimbursed,
            carol,
            "reimbursed",
            `Reimbursement issued with reference REIMB-${id}.`,
          ),
        ],
      }),
    );
  }

  // 6. Draft owned by Bob.
  {
    const created = isoHoursAgo(now, 5);
    expenses.push(
      seedExpense({
        owner: bob,
        title: "Team retro whiteboard supplies",
        merchant: "Paper & Post Co.",
        category: "office",
        amountCents: 8_450,
        expenseDate: seedDateKey(now, 1),
        receiptRef: null,
        notes: "Sticky notes, markers, and index cards for the quarterly retro.",
        status: "draft",
        createdAt: created,
        updatedAt: created,
        auditLog: [auditEntry(created, bob, "created", "Draft expense created.")],
      }),
    );
  }

  // 7. Draft owned by Carol in Operations.
  {
    const created = isoHoursAgo(now, 3);
    expenses.push(
      seedExpense({
        owner: carol,
        title: "Quarterly filing supplies",
        merchant: "Civic Office Depot",
        category: "office",
        amountCents: 5_620,
        expenseDate: seedDateKey(now, 0),
        receiptRef: null,
        notes: "Folders and archival boxes for quarterly close documentation.",
        status: "draft",
        createdAt: created,
        updatedAt: created,
        auditLog: [auditEntry(created, carol, "created", "Draft expense created.")],
      }),
    );
  }

  return {
    version: 1,
    departments: DEPARTMENTS.map((name) => ({
      name,
      capCents: DEPARTMENT_CAPS[name],
    })),
    users: [alice, bob, carol, noah, nadia],
    expenses,
  };
}
