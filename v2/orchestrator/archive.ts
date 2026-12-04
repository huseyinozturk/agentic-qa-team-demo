// Full per-attempt evidence archival in `<controlDir>/attempts/` and
// pre-audit snapshots in `<controlDir>/snapshots/pre-audit/`.
// Secrets are redacted via scripts/redact.ts; nothing else is truncated.
import fs from 'node:fs';
import path from 'node:path';
import { redact } from '../../scripts/redact.ts';
import type { AdapterResult, JobRequest } from '../adapters/types.ts';

function safeName(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '__');
}

function copyDirRecursive(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

export type AttemptArchiveInput = {
  req: JobRequest;
  res: AdapterResult;
  gateErrors: string[];
  outcome: 'done' | 'gate_rejected' | 'adapter_error' | 'rate_limited';
  startedAt: string;
  finishedAt: string;
};

export function archiveAttempt(input: AttemptArchiveInput): string {
  const { req, res, gateErrors, outcome, startedAt, finishedAt } = input;
  const jobAttemptsDir = path.join(req.controlDir, 'attempts', safeName(req.jobId));
  fs.mkdirSync(jobAttemptsDir, { recursive: true });
  let seq = 1;
  while (fs.existsSync(path.join(jobAttemptsDir, `attempt-${seq}`))) seq += 1;
  const dir = path.join(jobAttemptsDir, `attempt-${seq}`);
  fs.mkdirSync(dir, { recursive: true });

  // 1. Final prompt (redacted, full)
  fs.writeFileSync(path.join(dir, 'prompt.txt'), redact(req.prompt).text + '\n');

  // 2. Raw answer (redacted, full)
  const raw = res.rawOutput !== undefined ? redact(res.rawOutput).text : '';
  fs.writeFileSync(path.join(dir, 'raw-output.txt'), raw + (raw.endsWith('\n') || !raw ? '' : '\n'));

  // 3. Tool calls with FULL inputs (redacted)
  const redactedTools = (res.toolTrace ?? []).map((t) => ({
    tool: t.tool,
    input: redact(t.input).text,
  }));
  fs.writeFileSync(path.join(dir, 'tool-trace.json'), JSON.stringify(redactedTools, null, 2) + '\n');

  // 4. Denied calls (redacted, full)
  const redactedDenials = (res.denials ?? []).map((d) => redact(d).text);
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
    error: res.error ? redact(res.error).text : null,
    gateErrors,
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
  if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
    copyDirRecursive(path.join(req.workspaceDir, 'e2e', 'web'), path.join(dir, 'e2e-web'));
    const absOut = path.join(req.workspaceDir, req.outputPath);
    if (fs.existsSync(absOut)) {
      fs.copyFileSync(absOut, path.join(dir, 'output.json'));
    }
  } else {
    const absOut = path.join(req.workspaceDir, req.outputPath);
    if (fs.existsSync(absOut)) {
      fs.copyFileSync(absOut, path.join(dir, 'output.json'));
    }
  }

  // 7. If an external T3 bridge response.json exists, copy it into the attempt folder.
  // If this attempt did NOT succeed (will retry), remove the active response.json
  // so the bridge adapter writes a fresh request and waits for the new attempt's answer.
  const extResp = path.join(req.controlDir, 'jobs', req.jobId, 'response.json');
  if (fs.existsSync(extResp)) {
    fs.copyFileSync(extResp, path.join(dir, 'external-response.json'));
    if (outcome !== 'done') {
      fs.unlinkSync(extResp);
    }
  }

  return dir;
}

// Captures a frozen copy of e2e/web/ and work/ in `<controlDir>/snapshots/pre-audit/`
// immediately before the auditor runs (idempotent across resumes).
export function snapshotPreAudit(workspaceDir: string, controlDir: string): string {
  const snapDir = path.join(controlDir, 'snapshots', 'pre-audit');
  const marker = path.join(snapDir, 'snapshot-meta.json');
  if (fs.existsSync(marker)) return snapDir;
  fs.mkdirSync(snapDir, { recursive: true });
  copyDirRecursive(path.join(workspaceDir, 'e2e', 'web'), path.join(snapDir, 'e2e-web'));
  copyDirRecursive(path.join(workspaceDir, 'work'), path.join(snapDir, 'work'));
  fs.writeFileSync(
    marker,
    JSON.stringify({ capturedAt: new Date().toISOString(), workspaceDir }, null, 2) + '\n',
  );
  return snapDir;
}
