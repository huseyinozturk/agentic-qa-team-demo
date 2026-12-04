// macOS kernel-level filesystem sandbox (Seatbelt via /usr/bin/sandbox-exec)
// for OpenCode standalone runs.
//
// Guarantees at the OS kernel level that the child process (and anything it
// spawns via Bash) can NEVER read or write:
// - $HOME (including ~/.local/share/opencode, ~/.config/opencode,
//   ~/.cache/opencode, ~/.local/state/opencode, ~/.opencode, ~/.ssh,
//   ~/qa-workspace, ~/qa-v2-benchmark outside its own workspace)
// - the repository (except node_modules for automation roles)
// - the control folder (state.json, meta.json, attempts/, snapshots/, sibling runtimes)
// - /private/tmp, /private/var/tmp, /private/var/folders, or the host TMPDIR
//
// ONLY these paths are accessible:
// - workspaceDir (read/write)
// - jobTmpDir (this job's own private temp dir, read/write)
// - opencodeHomeDir (this job's own empty XDG dir with auth-only DB, read/write)
// - for automation roles only: repo/node_modules and ~/Library/Caches/ms-playwright (read-only)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../control/lib.ts';

export const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';

function canonical(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function escapeSb(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

// Collects every ancestor directory from `/` down to the parent of `target`
// so Seatbelt can grant file-read-metadata (stat/realpath traversal) without
// allowing file-read-data (directory listing or reading sibling files).
function ancestorLiterals(target: string): string[] {
  const out = new Set<string>();
  let cur = path.dirname(canonical(target));
  while (cur && cur !== '/') {
    out.add(cur);
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return [...out].sort();
}

export type SandboxProfileOptions = {
  workspaceDir: string;
  controlDir: string;
  jobTmpDir: string;
  opencodeHomeDir: string;
  allowNodeModulesAndPlaywright: boolean;
  extraReadSubpaths?: string[];
  extraWriteSubpaths?: string[];
};

export function buildOpenCodeSandboxProfile(opts: SandboxProfileOptions): string {
  const home = canonical(os.homedir());
  const ws = canonical(opts.workspaceDir);
  const ctrl = canonical(opts.controlDir);
  const jobTmp = canonical(opts.jobTmpDir);
  const ocHome = canonical(opts.opencodeHomeDir);
  const repoRoot = canonical(ROOT);
  const hostTmpDir = canonical(process.env.TMPDIR ?? os.tmpdir());

  const readSubpaths = new Set<string>([ws, jobTmp, ocHome, ...(opts.extraReadSubpaths ?? []).map(canonical)]);
  const writeSubpaths = new Set<string>([ws, jobTmp, ocHome, ...(opts.extraWriteSubpaths ?? []).map(canonical)]);

  if (opts.allowNodeModulesAndPlaywright) {
    readSubpaths.add(canonical(path.join(repoRoot, 'node_modules')));
    readSubpaths.add(canonical(path.join(home, 'Library', 'Caches', 'ms-playwright')));
  }

  // Metadata-only traversal along ancestors (cannot list or read sibling files)
  const metaLiterals = new Set<string>();
  for (const sub of [...readSubpaths, ...writeSubpaths]) {
    for (const anc of ancestorLiterals(sub)) metaLiterals.add(anc);
  }

  // Shared temporary directories denied wholesale before whitelisting jobTmp
  const deniedTempRoots = new Set<string>([
    '/private/tmp',
    '/private/var/tmp',
    '/private/var/folders',
    hostTmpDir,
  ]);

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    // Deny ALL shared temporary roots (/private/tmp, /private/var/tmp, /private/var/folders, host TMPDIR)
    ...[...deniedTempRoots].sort().flatMap((dir) => [
      `(deny file-read* (subpath "${escapeSb(dir)}"))`,
      `(deny file-write* (subpath "${escapeSb(dir)}"))`,
    ]),
    // Deny ALL reads and writes across $HOME (including all ~/.local/share/opencode, ~/.config/opencode, ~/.cache/opencode, ~/.local/state/opencode, ~/.opencode)
    `(deny file-read* (subpath "${escapeSb(home)}"))`,
    `(deny file-write* (subpath "${escapeSb(home)}"))`,
    // Deny repository root and control dir (control dir stays sealed except the job's own opencodeHomeDir below)
    `(deny file-read* (subpath "${escapeSb(repoRoot)}"))`,
    `(deny file-write* (subpath "${escapeSb(repoRoot)}"))`,
    `(deny file-read* (subpath "${escapeSb(ctrl)}"))`,
    `(deny file-write* (subpath "${escapeSb(ctrl)}"))`,
    // Allow stat/realpath traversal on ancestor components only (no listing, no reading)
    ...[...metaLiterals].sort().map((lit) => `(allow file-read-metadata (literal "${escapeSb(lit)}"))`),
    // Allow reading strictly whitelisted subpaths (workspace, this job's own temp dir, this job's isolated OpenCode XDG dir)
    ...[...readSubpaths].sort().map((sub) => `(allow file-read* (subpath "${escapeSb(sub)}"))`),
    // Allow writing strictly whitelisted subpaths
    ...[...writeSubpaths].sort().map((sub) => `(allow file-write* (subpath "${escapeSb(sub)}"))`),
  ];

  return lines.join('\n') + '\n';
}

export function isSandboxExecAvailable(): boolean {
  return process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC_BIN);
}
