// Bench-only: what the diagnosis tools for a finished TokenMart series
// (variance-funnel.ts and remeasure-heldout.ts) refuse to open. Three scenarios
// stay held out or belong to the benchmark, and four folders hold answer keys,
// scenario definitions, live workspaces or benchmark results. Reading one of
// them ends its use as evidence, so a wrong argument is refused by its name,
// before anything is opened.
import fs from 'node:fs';
import path from 'node:path';
import { refuseLinks } from './clearledger/outputs.ts';

const RUN_NAME = /^[a-z0-9][a-z0-9-]*$/;
/** The scenario itself, a run of it (`<name>-r1`) and the control folder of either. */
const PROTECTED_NAME = /^(?:noisy-tickets|change-rename-ticket|security-order-access)(?:$|[-.])/i;
const PROTECTED_FOLDERS = new Set(['scenarios', 'answer-key', 'qa-workspace', 'qa-v2-benchmark']);

export function refuseProtectedName(name: string, what: string): void {
  if (PROTECTED_NAME.test(name)) throw new Error(`${what} belongs to a protected scenario, which this tool never opens`);
}

export function assertRunName(run: string): void {
  if (!RUN_NAME.test(run)) throw new Error('a run name holds lowercase letters, digits and hyphens only');
  refuseProtectedName(run, `run ${run}`);
}

/** The absolute path, when no part of it is protected and none is a symlink that could lead somewhere else. */
export function allowedPath(target: string, what: string): string {
  const abs = path.resolve(target);
  for (const segment of abs.split(path.sep)) {
    refuseProtectedName(segment, what);
    // Without regard to letter case: macOS opens `Scenarios` and `scenarios` as one folder.
    if (PROTECTED_FOLDERS.has(segment.toLowerCase())) throw new Error(`${what} lies in the protected folder "${segment}", which this tool never opens`);
  }
  refuseLinks(abs, what);
  return abs;
}

/** Refuses a workspace with a symlink in one of these folders: it would be skipped in silence or lead to files of somebody else. */
export function refuseLinksInside(workspace: string, folders: readonly string[], what: string): void {
  for (const folder of folders) {
    const dir = path.join(workspace, folder);
    refuseLinks(dir, `${what}: ${folder}`);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`${what} holds a symlink: ${path.relative(workspace, path.join(entry.parentPath, entry.name))}`);
    }
  }
}
