// Full per-attempt evidence archival in `<controlDir>/attempts/` and
// pre-audit snapshots in `<controlDir>/snapshots/pre-audit/`.
// Secrets are redacted via scripts/redact.ts; nothing else is truncated. A PNG
// that redaction would have to rewrite is skipped rather than corrupted.
import fs from 'node:fs';
import path from 'node:path';
import { redact } from '../../scripts/redact.ts';
import type { AdapterResult, JobRequest } from '../adapters/types.ts';
import { resolveRegularFile, walkRegularFiles } from './safe-fs.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile } from '../profile.ts';
import { resolveActorEnv, scrubSecrets } from './actor-env.ts';

/** Resolved runner-account credential values to scrub from archived files. */
function actorSecretsForControlDir(controlDir: string): string[] {
  try {
    const profile = loadEffectiveProfile(controlDir) ?? loadBuiltinTokenMartProfile();
    return resolveActorEnv(profile).secrets;
  } catch {
    return [];
  }
}

function scrubSecretBytes(buffer: Buffer, secrets: readonly string[]): Buffer {
  if (secrets.length === 0) return buffer;
  let encoding: 'utf8' | 'latin1' = 'utf8';
  try {
    STRICT_UTF8.decode(buffer);
  } catch {
    encoding = 'latin1';
  }
  const text = buffer.toString(encoding);
  const scrubbed = scrubSecrets(text, secrets);
  if (scrubbed === text) return buffer;
  return Buffer.from(scrubbed, encoding);
}

function safeName(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '__');
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Redact one file's bytes. Valid UTF-8 (NUL bytes and a BOM included) is
 * redacted as text. Anything else (a PNG, a Latin-1 log, a binary blob) is
 * scanned byte for byte as Latin-1, so an ASCII secret embedded in it is still
 * replaced. When nothing matches, the original bytes are kept exactly.
 */
export function redactFileBytes(buffer: Buffer, secrets: readonly string[] = []): Buffer {
  let encoding: 'utf8' | 'latin1' = 'utf8';
  try {
    STRICT_UTF8.decode(buffer);
  } catch {
    encoding = 'latin1';
  }
  const text = scrubSecrets(buffer.toString(encoding), secrets);
  const result = redact(text);
  return Object.keys(result.hits).length === 0 && text === buffer.toString(encoding) ? buffer : Buffer.from(result.text, encoding);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The bytes to archive for one workspace file, or null when it must not be
 * copied. A PNG (a visual-check screenshot in `work/visual-evidence/`, a
 * runner capture) is kept byte for byte when redaction finds nothing. If a
 * secret-like pattern matches inside it, text redaction would rewrite chunk
 * bytes and leave a corrupt image, so the file is skipped instead: the
 * archive never holds the secret and never holds a broken PNG.
 */
export function archivableFileBytes(buffer: Buffer, secrets: readonly string[] = []): Buffer | null {
  const redacted = redactFileBytes(buffer, secrets);
  if (redacted === buffer) return buffer;
  if (buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
  return redacted;
}

// Read one workspace file for the archive. O_NOFOLLOW refuses a symlink that
// replaced the file after the walk checked it, O_NONBLOCK keeps a FIFO from
// blocking the open, and fstat proves the opened handle is a regular file. A
// file that vanished (another area's job may be rewriting e2e/web) is skipped.
function readArchivableFile(abs: string): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return null;
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// Copy one workspace file (given by its workspace-relative path) into the
// archive. safe-fs refuses a symlink in ANY segment below the workspace, not
// only the last one, so `work/automation -> /host/dir` cannot make the archive
// copy a host file. Every copy goes through archivableFileBytes().
function copyWorkspaceFile(workspaceDir: string, relative: string, dest: string, secrets: readonly string[] = []): void {
  const abs = resolveRegularFile(workspaceDir, relative);
  if (!abs) return;
  const buffer = readArchivableFile(abs);
  if (buffer === null) return;
  const bytes = archivableFileBytes(buffer, secrets);
  if (bytes === null) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bytes);
}

// Copy every regular file below a workspace folder. A symlinked folder (the
// root itself, an ancestor such as `e2e`, or any nested one) is never entered.
function copyWorkspaceDir(workspaceDir: string, relativeDir: string, dest: string, secrets: readonly string[] = []): void {
  const base = path.resolve(workspaceDir, relativeDir);
  for (const file of walkRegularFiles(workspaceDir, relativeDir)) {
    const buffer = readArchivableFile(file.abs);
    if (buffer === null) continue;
    const bytes = archivableFileBytes(buffer, secrets);
    if (bytes === null) continue;
    const target = path.join(dest, path.relative(base, file.abs));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
}

export type AttemptArchiveInput = {
  req: JobRequest;
  res: AdapterResult;
  gateErrors: string[];
  outcome: 'done' | 'gate_rejected' | 'adapter_error' | 'rate_limited';
  startedAt: string;
  finishedAt: string;
  /**
   * Stage 5 in packets: the workspace files this job owns. Only these are copied,
   * instead of all of `e2e/web/`, so the archive does not grow with the number of
   * packets times the number of specs. Left out, everything is copied.
   */
  scopedFiles?: readonly string[];
};

export function archiveAttempt(input: AttemptArchiveInput): string {
  const { req, res, gateErrors, outcome, startedAt, finishedAt, scopedFiles } = input;
  const actorSecrets = actorSecretsForControlDir(req.controlDir);
  const clean = (value: string): string => scrubSecrets(redact(value).text, actorSecrets);
  const jobAttemptsDir = path.join(req.controlDir, 'attempts', safeName(req.jobId));
  fs.mkdirSync(jobAttemptsDir, { recursive: true });
  let seq = 1;
  while (fs.existsSync(path.join(jobAttemptsDir, `attempt-${seq}`))) seq += 1;
  const dir = path.join(jobAttemptsDir, `attempt-${seq}`);
  fs.mkdirSync(dir, { recursive: true });

  // 1. Final prompt (redacted, full)
  fs.writeFileSync(path.join(dir, 'prompt.txt'), clean(req.prompt) + '\n');

  // 2. Raw answer (redacted, full)
  const raw = res.rawOutput !== undefined ? clean(res.rawOutput) : '';
  fs.writeFileSync(path.join(dir, 'raw-output.txt'), raw + (raw.endsWith('\n') || !raw ? '' : '\n'));

  // 3. Tool calls with FULL inputs (redacted)
  const redactedTools = (res.toolTrace ?? []).map((t) => ({
    tool: t.tool,
    input: clean(t.input),
  }));
  fs.writeFileSync(path.join(dir, 'tool-trace.json'), JSON.stringify(redactedTools, null, 2) + '\n');

  // 4. Denied calls (redacted, full)
  const redactedDenials = (res.denials ?? []).map((d) => clean(d));
  fs.writeFileSync(path.join(dir, 'denials.json'), JSON.stringify(redactedDenials, null, 2) + '\n');

  // 5. Metadata (provider, model, options, errors, cost, tokens, duration, T3 activity)
  const meta: Record<string, unknown> = {
    seq,
    jobId: req.jobId,
    role: req.role.id,
    area: req.area ?? null,
    attempt: req.attempt,
    provider: req.provider,
    model: req.model,
    options: req.options ?? null,
    outcome,
    adapterStatus: res.status,
    error: res.error ? clean(res.error) : null,
    gateErrors: gateErrors.map((e) => clean(e)),
    usage: res.usage,
    toolCallCount: redactedTools.length,
    denialCount: redactedDenials.length,
    startedAt,
    finishedAt,
  };
  if (res.openedFiles !== undefined) meta.openedFiles = res.openedFiles;
  if (res.missingMetrics !== undefined) meta.missingMetrics = res.missingMetrics;
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

  // 6. For automation jobs: snapshot e2e/web/ and the job's output file BEFORE any retry
  if (scopedFiles !== undefined) {
    const root = 'e2e/web/';
    for (const file of scopedFiles) {
      if (!file.startsWith(root)) throw new Error(`the archive of ${req.jobId} takes specs of ${root} only: ${file}`);
      copyWorkspaceFile(req.workspaceDir, file, path.join(dir, 'e2e-web', ...file.slice(root.length).split('/')), actorSecrets);
    }
  } else if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
    copyWorkspaceDir(req.workspaceDir, 'e2e/web', path.join(dir, 'e2e-web'), actorSecrets);
  }
  // The role's own output file is agent-written too: redact it like the specs.
  copyWorkspaceFile(req.workspaceDir, req.outputPath, path.join(dir, 'output.json'), actorSecrets);

  return dir;
}

// Captures a frozen copy of e2e/web/ and work/ in `<controlDir>/snapshots/pre-audit/`
// immediately before the auditor runs (idempotent across resumes).
export function snapshotPreAudit(workspaceDir: string, controlDir: string): string {
  const snapDir = path.join(controlDir, 'snapshots', 'pre-audit');
  const marker = path.join(snapDir, 'snapshot-meta.json');
  if (fs.existsSync(marker)) return snapDir;
  fs.mkdirSync(snapDir, { recursive: true });
  const actorSecrets = actorSecretsForControlDir(controlDir);
  copyWorkspaceDir(workspaceDir, 'e2e/web', path.join(snapDir, 'e2e-web'), actorSecrets);
  copyWorkspaceDir(workspaceDir, 'work', path.join(snapDir, 'work'), actorSecrets);
  fs.writeFileSync(
    marker,
    JSON.stringify({ capturedAt: new Date().toISOString(), workspaceDir }, null, 2) + '\n',
  );
  return snapDir;
}
