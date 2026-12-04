// macOS kernel-level filesystem sandbox (Seatbelt via /usr/bin/sandbox-exec)
// for OpenCode standalone runs.
//
// Guarantees at the OS kernel level that the child process (and anything it
// spawns via Bash) can NEVER read or write the repository, the control folder,
// ~/qa-workspace, ~/qa-v2-benchmark (outside its own workspace), or ~/.ssh.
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

// Collects every ancestor directory between `base` (inclusive) and `target` (exclusive)
// so Seatbelt can grant file-read-metadata (stat/realpath traversal) without
// allowing file-read-data (directory listing or file reads).
function ancestorLiterals(base: string, target: string): string[] {
  const out = new Set<string>();
  const normBase = canonical(base);
  let cur = path.dirname(canonical(target));
  while (cur.startsWith(normBase) && cur.length >= normBase.length) {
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
  allowNodeModulesAndPlaywright: boolean;
  extraReadSubpaths?: string[];
  extraWriteSubpaths?: string[];
};

export function buildOpenCodeSandboxProfile(opts: SandboxProfileOptions): string {
  const home = canonical(os.homedir());
  const ws = canonical(opts.workspaceDir);
  const ctrl = canonical(opts.controlDir);
  const repoRoot = canonical(ROOT);
  const tmpDir = canonical(process.env.TMPDIR ?? os.tmpdir());

  const opencodeReadDirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.local', 'share', 'opencode'),
    path.join(home, '.config', 'opencode'),
    path.join(home, '.cache', 'opencode'),
    path.join(home, '.local', 'state', 'opencode'),
    path.join(home, '.opencode'),
  ].map(canonical);

  const opencodeWriteDirs = [
    path.join(home, '.local', 'share', 'opencode'),
    path.join(home, '.cache', 'opencode'),
    path.join(home, '.local', 'state', 'opencode'),
    path.join(home, '.opencode'),
  ].map(canonical);

  const readSubpaths = new Set<string>([ws, tmpDir, ...opencodeReadDirs, ...(opts.extraReadSubpaths ?? []).map(canonical)]);
  const writeSubpaths = new Set<string>([ws, tmpDir, ...opencodeWriteDirs, ...(opts.extraWriteSubpaths ?? []).map(canonical)]);

  if (opts.allowNodeModulesAndPlaywright) {
    readSubpaths.add(canonical(path.join(repoRoot, 'node_modules')));
    readSubpaths.add(canonical(path.join(home, 'Library', 'Caches', 'ms-playwright')));
  }

  // Metadata-only traversal along ancestors inside $HOME (cannot list or read files)
  const metaLiterals = new Set<string>();
  for (const sub of readSubpaths) {
    for (const anc of ancestorLiterals(home, sub)) metaLiterals.add(anc);
  }
  if (opts.allowNodeModulesAndPlaywright) {
    for (const anc of ancestorLiterals(home, path.join(repoRoot, 'node_modules'))) metaLiterals.add(anc);
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    // Deny ALL reads and writes across $HOME by default
    `(deny file-read* (subpath "${escapeSb(home)}"))`,
    `(deny file-write* (subpath "${escapeSb(home)}"))`,
    // Also explicitly deny repo root and control dir even if located outside $HOME (e.g., /tmp)
    `(deny file-read* (subpath "${escapeSb(repoRoot)}"))`,
    `(deny file-write* (subpath "${escapeSb(repoRoot)}"))`,
    `(deny file-read* (subpath "${escapeSb(ctrl)}"))`,
    `(deny file-write* (subpath "${escapeSb(ctrl)}"))`,
    // Allow stat/realpath traversal on ancestor components only (no listing, no reading)
    ...[...metaLiterals].sort().map((lit) => `(allow file-read-metadata (literal "${escapeSb(lit)}"))`),
    // Allow reading strictly whitelisted subpaths
    ...[...readSubpaths].sort().map((sub) => `(allow file-read* (subpath "${escapeSb(sub)}"))`),
    // Allow writing strictly whitelisted subpaths
    ...[...writeSubpaths].sort().map((sub) => `(allow file-write* (subpath "${escapeSb(sub)}"))`),
    // Re-assert deny on controlDir in case a caller ever passed it under a whitelisted temp dir
    `(deny file-read* (subpath "${escapeSb(ctrl)}"))`,
    `(deny file-write* (subpath "${escapeSb(ctrl)}"))`,
  ];

  return lines.join('\n') + '\n';
}

export function isSandboxExecAvailable(): boolean {
  return process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC_BIN);
}
