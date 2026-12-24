// Saved performance profiles (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md): three files for each journey in
// `<control folder>/perf/`, where no agent of the pipeline can write:
//   <journey>.trace.json    every call, for Phase 4b and for a person
//   <journey>.profile.json  totals, inventory and findings
//   <journey>.profile.md    the same for reading
// and, from Phase 4b, two files for each load script in `perf/scripts/`:
//   <journey>.k6.js         the script; it holds no host and no credential
//   <journey>.k6.meta.json  hashes, expected calls and the result of the check
// Another run of the same journey replaces them. From Phase 4c, `perf/` also has:
//   approvals.json          who allowed which load (approvals.ts)
//   runs/<run-id>.json, .md the numbers of one load run; no run replaces another
// Every write is atomic and refuses a symlink (v2/orchestrator/safe-fs.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listRegularFiles, readOptionalRegularFileBytes, writeRegularFileAtomic } from '../orchestrator/safe-fs.ts';
import { controlDirFor } from '../orchestrator/workspace.ts';
import { parseStrictJson } from '../owner-answers.ts';
import { safePageText } from '../visual-page-text.ts';
import { renderPerfProfileMarkdown, renderPerfRunMarkdown } from './render.ts';
import { FINDING_KINDS, PerfProfileError, type FindingKind, type PerfLoadRun, type PerfProfile, type PerfScriptMeta, type PerfTrace } from './types.ts';

export const PERF_DIR = 'perf';
const SCRIPTS_DIR = `${PERF_DIR}/scripts`;
export const RUNS_DIR = `${PERF_DIR}/runs`;
export const APPROVALS_FILE = `${PERF_DIR}/approvals.json`;
/** File name stem of a journey: `routes-guest`, `spec-orders-001-as-member`. */
export const SAVED_JOURNEY_RE = /^[a-z0-9][a-z0-9-]{0,199}$/;
const PROFILE_SUFFIX = '.profile.json';
const MAX_PROFILE_BYTES = 32 * 1024 * 1024;

export type PerfFiles = { trace: string; profile: string; markdown: string };

export function sha256Hex(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** Refuse a planted folder before the browser or k6 starts, not only when the result is written. */
export function assertPerfDir(controlDir: string): void {
  for (const dir of [PERF_DIR, SCRIPTS_DIR, RUNS_DIR]) {
    const stat = fs.lstatSync(path.join(controlDir, dir), { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new PerfProfileError(`${dir} in the control folder must be a real directory, not a symlink or a file`);
  }
}

/** Write one journey; the names are relative to the control folder. */
export function writePerfProfile(controlDir: string, trace: PerfTrace, profile: PerfProfile): { files: PerfFiles; markdown: string } {
  const stem = `${PERF_DIR}/${trace.journey}`;
  const files = { trace: `${stem}.trace.json`, profile: `${stem}${PROFILE_SUFFIX}`, markdown: `${stem}.profile.md` };
  const markdown = renderPerfProfileMarkdown(profile);
  writeRegularFileAtomic(controlDir, files.trace, `${JSON.stringify(trace, null, 2)}\n`);
  writeRegularFileAtomic(controlDir, files.profile, `${JSON.stringify(profile, null, 2)}\n`);
  writeRegularFileAtomic(controlDir, files.markdown, markdown);
  return { files, markdown };
}

export type PerfScriptFiles = { script: string; meta: string };

export function scriptFiles(journey: string): PerfScriptFiles {
  const stem = `${SCRIPTS_DIR}/${journey}.k6`;
  return { script: `${stem}.js`, meta: `${stem}.meta.json` };
}

/** Write what is known about a script, for example after the check. */
export function writePerfScriptMeta(controlDir: string, meta: PerfScriptMeta): PerfScriptFiles {
  const files = scriptFiles(meta.journey);
  writeRegularFileAtomic(controlDir, files.meta, `${JSON.stringify(meta, null, 2)}\n`);
  return files;
}

/** Write a script. Between the two writes the old hash does not match the new script, so nobody takes it for a checked one. */
export function writePerfScript(controlDir: string, meta: PerfScriptMeta, script: string): PerfScriptFiles {
  writeRegularFileAtomic(controlDir, scriptFiles(meta.journey).script, script);
  return writePerfScriptMeta(controlDir, meta);
}

export type PerfRunFiles = { json: string; markdown: string };

/** Write the numbers of one load run. */
export function writePerfRun(controlDir: string, run: PerfLoadRun): { files: PerfRunFiles; markdown: string } {
  const files = { json: `${RUNS_DIR}/${run.run_id}.json`, markdown: `${RUNS_DIR}/${run.run_id}.md` };
  const markdown = renderPerfRunMarkdown(run);
  writeRegularFileAtomic(controlDir, files.json, `${JSON.stringify(run, null, 2)}\n`);
  writeRegularFileAtomic(controlDir, files.markdown, markdown);
  return { files, markdown };
}

// ---------------------------------------------------------------- for the run report

export type PerfSummaryRow = {
  journey: string;
  mode: string;
  actor: string;
  requests: number;
  transfer_bytes: number;
  findings: Partial<Record<FindingKind, number>>;
};

export type PerfSummary = { journeys: PerfSummaryRow[]; unreadable: string[] };

function summaryRow(raw: unknown): PerfSummaryRow | null {
  const profile = raw as Partial<PerfProfile> | null;
  if (profile?.kind !== 'perf-profile' || profile.version !== 1 || profile.observed_only !== true) return null;
  const { journey, totals, findings } = profile;
  if (typeof journey?.id !== 'string' || typeof journey.mode !== 'string' || typeof journey.actor !== 'string') return null;
  if (![totals?.requests, totals?.transfer_bytes].every((count) => Number.isInteger(count) && count! >= 0) || !Array.isArray(findings)) return null;
  const counts: PerfSummaryRow['findings'] = {};
  for (const item of findings) {
    if (!FINDING_KINDS.includes(item?.kind)) return null;
    counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  }
  return {
    journey: safePageText(journey.id),
    mode: safePageText(journey.mode),
    actor: safePageText(journey.actor),
    requests: totals!.requests,
    transfer_bytes: totals!.transfer_bytes,
    findings: counts,
  };
}

/** What the saved profiles say, for the run report; undefined when there are none. It never throws. */
export function inspectPerfProfiles(workspaceDir: string): PerfSummary | undefined {
  const controlDir = controlDirFor(workspaceDir);
  const summary: PerfSummary = { journeys: [], unreadable: [] };
  for (const { name } of listRegularFiles(controlDir, PERF_DIR, PROFILE_SUFFIX)) {
    let row: PerfSummaryRow | null = null;
    try {
      const bytes = readOptionalRegularFileBytes(controlDir, `${PERF_DIR}/${name}`, { maxBytes: MAX_PROFILE_BYTES });
      row = bytes === null ? null : summaryRow(parseStrictJson(bytes, name));
    } catch {
      // Listed below; a report never fails because of a profile.
    }
    if (row) summary.journeys.push(row);
    else summary.unreadable.push(safePageText(name));
  }
  return summary.journeys.length + summary.unreadable.length === 0 ? undefined : summary;
}
