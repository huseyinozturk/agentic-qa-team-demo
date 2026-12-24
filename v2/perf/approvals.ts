// Approvals of small load runs (real, Phase 4c of
// docs/adr/startup-onboarding-roadmap.md), in `<control folder>/perf/approvals.json`,
// where no agent of the pipeline can write.
//
// An approval is what one person (`human:<name>`) allowed: exactly one script, by
// its hash, with exactly the origin of each surface where it passed its check, up to
// three caps. It can expire and it can be revoked. Nothing else about it changes,
// and no entry is ever deleted.
//
// Fail closed:
// - Only a script that passed the check with one virtual user can be approved.
// - `resolveApproval` asks everything again before a run: a script, a check, a
//   trace or a host that changed makes the approval stale.
// - A linked, large, broken or edited file stops every command. Each entry has a
//   hash of its own fields, and the ids are the positions in the file, so a cap
//   that was raised by hand or an entry that is gone from the middle is noticed.
//   This is a checksum and no signature: whoever can write in the control folder
//   can also write a new approval, and an approver name is what the caller passes.
import { readOptionalRegularFileBytes, writeRegularFileAtomic } from '../orchestrator/safe-fs.ts';
import { approverProblem, parseStrictJson, prototypeKeyPath } from '../owner-answers.ts';
import { openInputsTarget } from '../requirements-intake.ts';
import { safePageText } from '../visual-page-text.ts';
import { callsPerIteration, isTimestamp, readHosts, readOrigins, readVerifiedScript, SHA256_RE, type VerifiedScript } from './read-script.ts';
import { count, list, object, oneOf, word } from './redact-trace.ts';
import { APPROVALS_FILE, assertPerfDir, SAVED_JOURNEY_RE, sha256Hex } from './store.ts';
import { describeOrigins, sameOrigins } from './target.ts';
import { APPROVAL_STATUSES, BATCH_PER_HOST, K6_GRACE_S, PerfLoadError, SMOKE_CEILINGS, type ApprovalStatus, type PerfApproval } from './types.ts';

export const MAX_APPROVALS = 1_000;
export const MAX_APPROVALS_BYTES = 2 * 1024 * 1024;
const APPROVAL_ID_RE = /^PERF-APR-[1-9]\d{0,5}$/;
const EXPIRY_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{3}))?)?Z$/;
const ENTRY_KEYS: ReadonlyArray<keyof PerfApproval> = [
  'id', 'journey', 'script_sha256', 'target_hosts', 'target_origins', 'batch_per_host', 'max_vus', 'max_duration_s', 'max_rps', 'approved_by', 'approved_at',
  'expires_at', 'status', 'revoked_at', 'entry_sha256',
];
const CAPS = ['max_vus', 'max_duration_s', 'max_rps'] as const;
type Cap = (typeof CAPS)[number];
const CAP_FLAGS: Record<Cap, string> = { max_vus: '--max-vus', max_duration_s: '--max-duration-s', max_rps: '--max-rps' };

function fail(message: string): never {
  throw new PerfLoadError(message);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Run a shared helper and report its refusal as an error of this module. */
export function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof PerfLoadError) throw error;
    fail(errorMessage(error));
  }
}

// ---------------------------------------------------------------- the file

type Unsealed = Omit<PerfApproval, 'entry_sha256'>;

/** The hash of an entry, over its fields in one fixed order. */
function seal(entry: Unsealed): PerfApproval {
  const fields = ENTRY_KEYS.filter((key) => key !== 'entry_sha256').map((key) => [key, entry[key as keyof Unsealed]]);
  return { ...entry, entry_sha256: sha256Hex(JSON.stringify(fields)) };
}

const idAt = (index: number): string => `PERF-APR-${index + 1}`;

function timestamp(value: unknown, where: string): string {
  if (!isTimestamp(value)) throw new Error(`${where} is no ISO-8601 UTC timestamp`);
  return value;
}

/** The time of a command. Another spelling would be written into a file that no command reads any more. */
export const timeOf = (now: string | undefined): string => guarded(() => timestamp(now ?? new Date().toISOString(), 'now'));

function approver(value: unknown, where: string): string {
  const problem = approverProblem(value);
  if (problem) throw new Error(`${where} ${problem}`);
  // A name that looks like a token would be shown in every report.
  if (safePageText(value as string) !== value) throw new Error(`${where} holds what looks like a secret, not a name`);
  return value as string;
}

function capped(value: unknown, cap: Cap, where: string): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > SMOKE_CEILINGS[cap]) throw new Error(`${where} must be a whole number from 1 to ${SMOKE_CEILINGS[cap]}`);
  return value as number;
}

function readApproval(raw: unknown, index: number): PerfApproval {
  const where = `approvals[${index}]`;
  const item = object<PerfApproval>(raw, ENTRY_KEYS, where);
  const at = (name: keyof PerfApproval): string => `${where}.${name}`;
  if (item.id !== idAt(index)) throw new Error(`${at('id')} is out of order: an entry was removed, added or moved by hand`);
  const batch = count(item.batch_per_host, at('batch_per_host'));
  if (batch < BATCH_PER_HOST.min || batch > BATCH_PER_HOST.max) throw new Error(`${at('batch_per_host')} is out of range`);
  const status = oneOf(item.status, APPROVAL_STATUSES, at('status'));
  if ((status === 'revoked') !== (item.revoked_at !== null)) throw new Error(`${at('status')} and ${at('revoked_at')} do not agree`);
  const hosts = readHosts(item.target_hosts, at('target_hosts'));
  const entry = seal({
    id: idAt(index),
    journey: word(item.journey, SAVED_JOURNEY_RE, at('journey')),
    script_sha256: word(item.script_sha256, SHA256_RE, at('script_sha256')),
    target_hosts: hosts,
    target_origins: readOrigins(item.target_origins, hosts, at('target_origins')),
    batch_per_host: batch,
    max_vus: capped(item.max_vus, 'max_vus', at('max_vus')),
    max_duration_s: capped(item.max_duration_s, 'max_duration_s', at('max_duration_s')),
    max_rps: capped(item.max_rps, 'max_rps', at('max_rps')),
    approved_by: approver(item.approved_by, at('approved_by')),
    approved_at: timestamp(item.approved_at, at('approved_at')),
    expires_at: item.expires_at === null ? null : timestamp(item.expires_at, at('expires_at')),
    status,
    revoked_at: item.revoked_at === null ? null : timestamp(item.revoked_at, at('revoked_at')),
  });
  if (item.entry_sha256 !== entry.entry_sha256) throw new Error(`${where} was changed after it was written: its hash differs`);
  return entry;
}

function parseApprovals(bytes: Buffer): PerfApproval[] {
  const raw = parseStrictJson(bytes, 'the file');
  if (prototypeKeyPath(raw)) throw new Error('it contains a prototype key');
  const file = object<{ version: 1; kind: string; approvals: unknown }>(raw, ['version', 'kind', 'approvals'], 'the file');
  if (file.version !== 1 || file.kind !== 'perf-approvals') throw new Error('kind or version is not that of an approvals file');
  return list(file.approvals, MAX_APPROVALS, 'approvals').map(readApproval);
}

type Loaded = { bytes: Buffer | null; approvals: PerfApproval[] };

function loadApprovals(controlDir: string): Loaded {
  try {
    const bytes = readOptionalRegularFileBytes(controlDir, APPROVALS_FILE, { maxBytes: MAX_APPROVALS_BYTES });
    return { bytes, approvals: bytes === null ? [] : parseApprovals(bytes) };
  } catch (error) {
    fail(`${APPROVALS_FILE} cannot be trusted (fail-closed): ${errorMessage(error).replace(/^malformed capture result: /, '').replace(`${APPROVALS_FILE}: `, '')}`);
  }
}

/** Write the file, unless somebody else wrote it since it was read. */
function saveApprovals(controlDir: string, before: Loaded, approvals: PerfApproval[]): void {
  const text = `${JSON.stringify({ version: 1, kind: 'perf-approvals', approvals }, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_APPROVALS_BYTES) fail(`${APPROVALS_FILE} would exceed ${MAX_APPROVALS_BYTES} bytes`);
  const now = loadApprovals(controlDir).bytes;
  if (now === null ? before.bytes !== null : before.bytes === null || !now.equals(before.bytes)) fail(`${APPROVALS_FILE} was changed by another command meanwhile; nothing was written, try again`);
  guarded(() => writeRegularFileAtomic(controlDir, APPROVALS_FILE, text));
}

/** The control folder of a workspace that exists, with real `perf` folders. */
export function openPerfControl(workspaceDir: string): { workspaceDir: string; controlDir: string } {
  return guarded(() => {
    const { wsAbs, ctrlDir, controlExists } = openInputsTarget(workspaceDir);
    if (!controlExists) fail('the workspace has no control folder; create it with init first');
    assertPerfDir(ctrlDir);
    return { workspaceDir: wsAbs, controlDir: ctrlDir };
  });
}

// ---------------------------------------------------------------- what an approval allows today

export type ApprovedScript = VerifiedScript & { approval: PerfApproval };

/** Everything that must still hold. Throws with the first thing that does not. */
function assertCurrent(controlDir: string, approval: PerfApproval, now: string): ApprovedScript {
  const { id, journey } = approval;
  if (approval.status !== 'active') fail(`approval ${id} was revoked at ${approval.revoked_at}`);
  if (approval.expires_at !== null && now >= approval.expires_at) fail(`approval ${id} expired at ${approval.expires_at}`);
  const verified = readVerifiedScript(controlDir, journey);
  if (verified.meta.script_sha256 !== approval.script_sha256) fail(`the script of ${journey} is not the one that approval ${id} names: its SHA-256 differs; a person must approve the new one`);
  if (verified.meta.batch_per_host !== approval.batch_per_host) fail(`approval ${id} was given for another number of parallel calls than the script has now`);
  const checked = verified.meta.fidelity.verified_target_hosts;
  if (checked.join('\n') !== approval.target_hosts.join('\n')) fail(`the last check of ${journey} ran against ${checked.join(', ')}, but approval ${id} is for ${approval.target_hosts.join(', ')}`);
  const { target_origins: origins } = verified.meta;
  if (!sameOrigins(origins, approval.target_origins)) fail(`the last check of ${journey} ran against ${describeOrigins(origins)}, but approval ${id} is for ${describeOrigins(approval.target_origins)}`);
  return { ...verified, approval };
}

/** The approval of a run with the bytes of its script, or an error: missing, revoked, expired, stale or edited. */
export function resolveApproval(controlDir: string, id: string, now: string): ApprovedScript {
  if (typeof id !== 'string' || !APPROVAL_ID_RE.test(id)) fail('--approval must be the id of an approval, for example PERF-APR-1; perf-approvals lists them');
  const approval = loadApprovals(controlDir).approvals.find((entry) => entry.id === id);
  if (approval === undefined) fail(`there is no approval ${id}; a person gives one with perf-approve`);
  return assertCurrent(controlDir, approval, now);
}

// ---------------------------------------------------------------- approving

export type PerfApproveOptions = {
  workspaceDir: string;
  journey: string;
  /** `human:<name>`; there is no default, because somebody answers for the load. */
  approvedBy?: string;
  maxVus?: number;
  maxDurationS?: number;
  maxRps?: number;
  /** ISO-8601 in UTC, in the future; without it the approval holds until it is revoked. */
  expiresAt?: string;
  now?: string;
};

export type PerfApproveResult = {
  version: 1;
  /** In the control folder. */
  file: string;
  approval: PerfApproval;
  /** What the person should know about the load, for example the calls that change data. */
  warnings: string[];
};

function readExpiry(raw: string | undefined, now: string): string | null {
  if (raw === undefined) return null;
  const [, minutes, seconds = '00', milliseconds = '000'] = EXPIRY_RE.exec(raw) ?? [];
  const parsed = `${minutes}:${seconds}.${milliseconds}Z`;
  // A date such as 30 February would roll over to another day.
  if (minutes === undefined || !isTimestamp(parsed)) fail('--expires-at must be a UTC time such as 2027-01-31T18:00:00Z');
  return parsed > now ? parsed : fail('--expires-at must be in the future');
}

function loadWarnings(meta: VerifiedScript['meta'], caps: Pick<PerfApproval, Cap>): string[] {
  const { calls, signs_in: signsIn, writes } = callsPerIteration(meta);
  const changing = Object.entries(writes).map(([method, times]) => `${times} ${method}`).join(', ');
  return [
    `up to ${caps.max_rps * (caps.max_duration_s + K6_GRACE_S) + 1} requests for one run: no new journey starts after ${caps.max_duration_s} s, and running ones get at most ${K6_GRACE_S} s to finish`,
    ...(changing === '' ? [] : [`each journey sends ${changing} call(s), which can change data of the target every time; use a test environment`]),
    ...(signsIn ? ['each journey signs in again with the same test account, which a sign-in limit of the application can stop'] : []),
    ...(calls > caps.max_rps * caps.max_duration_s ? [`one journey has ${calls} calls, which is more than these caps let through in time; it can end without a complete journey`] : []),
  ];
}

/** Approve one checked script for small load runs, in the name of a person. */
export function approvePerfRun(opts: PerfApproveOptions): PerfApproveResult {
  const now = timeOf(opts.now);
  if (opts.approvedBy === undefined) fail('--by is required: the person who allows the load, as human:<name>');
  const approvedBy = guarded(() => approver(opts.approvedBy, '--by'));
  const given = { max_vus: opts.maxVus, max_duration_s: opts.maxDurationS, max_rps: opts.maxRps };
  const caps = Object.fromEntries(CAPS.map((cap) => {
    if (given[cap] === undefined) fail(`${CAP_FLAGS[cap]} is required: a whole number from 1 to ${SMOKE_CEILINGS[cap]}`);
    try {
      return [cap, capped(given[cap], cap, CAP_FLAGS[cap])];
    } catch (error) {
      return fail(`${errorMessage(error)}; export the script with perf-export for a larger load on your own infrastructure`);
    }
  })) as Record<Cap, number>;
  const expiresAt = readExpiry(opts.expiresAt, now);

  const { controlDir } = openPerfControl(opts.workspaceDir);
  const loaded = loadApprovals(controlDir);
  if (loaded.approvals.length >= MAX_APPROVALS) fail(`${APPROVALS_FILE} already has ${MAX_APPROVALS} approvals`);
  const { meta } = readVerifiedScript(controlDir, opts.journey);
  const approval = seal({
    id: idAt(loaded.approvals.length),
    journey: meta.journey,
    script_sha256: meta.script_sha256,
    target_hosts: meta.fidelity.verified_target_hosts,
    target_origins: meta.target_origins,
    batch_per_host: meta.batch_per_host,
    ...caps,
    approved_by: approvedBy,
    approved_at: now,
    expires_at: expiresAt,
    status: 'active',
    revoked_at: null,
  });
  saveApprovals(controlDir, loaded, [...loaded.approvals, approval]);
  return { version: 1, file: APPROVALS_FILE, approval, warnings: loadWarnings(meta, caps) };
}

// ---------------------------------------------------------------- listing and revoking

export type ListedApproval = PerfApproval & {
  /** `runnable`: perf-run would accept it now. `refused`: `detail` says why not. */
  state: 'runnable' | 'refused' | 'revoked';
  detail: string | null;
};

/** Every approval and whether it would be accepted now. Writes nothing. */
export function listPerfApprovals(workspaceDir: string, opts: { status?: ApprovalStatus | 'all'; now?: string } = {}): ListedApproval[] {
  const { controlDir } = openPerfControl(workspaceDir);
  const [status, now] = [opts.status ?? 'all', timeOf(opts.now)];
  return loadApprovals(controlDir).approvals.filter((entry) => status === 'all' || entry.status === status).map((entry) => {
    if (entry.status === 'revoked') return { ...entry, state: 'revoked', detail: null };
    try {
      assertCurrent(controlDir, entry, now);
      return { ...entry, state: 'runnable', detail: null };
    } catch (error) {
      return { ...entry, state: 'refused', detail: errorMessage(error) };
    }
  });
}

/** Take an approval back. It stays in the file, and its id is never used again. */
export function revokePerfApproval(workspaceDir: string, id: string, opts: { now?: string } = {}): PerfApproval {
  const { controlDir } = openPerfControl(workspaceDir);
  if (!APPROVAL_ID_RE.test(id)) fail('--revoke must be the id of an approval, for example PERF-APR-1');
  const loaded = loadApprovals(controlDir);
  const found = loaded.approvals.find((entry) => entry.id === id) ?? fail(`there is no approval ${id}`);
  if (found.status === 'revoked') fail(`approval ${id} is already revoked, since ${found.revoked_at}`);
  const { entry_sha256: _seal, ...entry } = found;
  const revoked = seal({ ...entry, status: 'revoked', revoked_at: timeOf(opts.now) });
  saveApprovals(controlDir, loaded, loaded.approvals.map((other) => (other.id === id ? revoked : other)));
  return revoked;
}
