// macOS kernel-level filesystem sandbox (Seatbelt via /usr/bin/sandbox-exec)
// for OpenCode standalone runs and the execution broker's runner jail.
//
// Guarantees at the OS kernel level that the child process (and anything it
// spawns) can NEVER read or write:
// - $HOME (including ~/.local/share/opencode, ~/.config/opencode,
//   ~/.cache/opencode, ~/.local/state/opencode, ~/.opencode, ~/.ssh,
//   ~/qa-workspace, ~/qa-v2-benchmark outside its own workspace)
// - the repository (node_modules only when allowNodeModulesAndPlaywright is set)
// - the control folder (state.json, meta.json, attempts/, snapshots/, sibling runtimes)
// - /private/tmp, /private/var/tmp, /private/var/folders, or the host TMPDIR
//
// ONLY these paths are accessible to an OpenCode job:
// - the role's declared reads and writes inside workspaceDir (per shard)
// - jobTmpDir (this job's own private temp dir, read/write)
// - opencodeHomeDir (this job's own XDG dir with the role-filtered auth DB, read/write)
// - loopback connections only (egress proxy and broker); no UNIX sockets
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
  workspaceReadSubpaths?: string[];
  workspaceReadLiterals?: string[];
  workspaceWriteSubpaths?: string[];
  workspaceWriteLiterals?: string[];
  allowedLoopbackPorts?: number[];
  /** false denies loopback too (a jail with no network at all); default true. */
  allowLoopback?: boolean;
};

/**
 * Check every lexical path segment before a runner or model is allowed to
 * address it.  A symlink in the middle of an otherwise safe-looking path can
 * turn a Seatbelt subpath grant into an escape.
 */
export function assertNoWorkspaceSymlinkEscape(workspaceDir: string, candidatePaths: string[]): void {
  const lexicalRoot = path.resolve(workspaceDir);
  let wsReal: string;
  try { wsReal = fs.realpathSync(workspaceDir); } catch { wsReal = lexicalRoot; }
  const inside = (root: string, target: string) => target === root || target.startsWith(`${root}${path.sep}`);
  for (const candidate of candidatePaths) {
    const lexical = path.resolve(candidate);
    // A caller may spell the workspace either way (`/var/...` or its real
    // `/private/var/...`); walk the segments from whichever root it used.
    const root = inside(lexicalRoot, lexical) ? lexicalRoot : inside(wsReal, lexical) ? wsReal : null;
    if (root === null) continue;
    const relative = path.relative(root, lexical);
    let current = root;
    for (const segment of relative ? relative.split(path.sep) : []) {
      current = path.join(current, segment);
      let stat: fs.Stats;
      try {
        // lstat, not existsSync: a dangling link is still a link.
        stat = fs.lstatSync(current);
      } catch {
        break;
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`refusing symlink inside workspace sandbox path: ${current}`);
      }
    }
    if (fs.existsSync(lexical)) {
      const real = fs.realpathSync(lexical);
      if (!inside(wsReal, real)) {
        throw new Error(`refusing workspace sandbox path outside workspace: ${lexical} -> ${real}`);
      }
    }
  }
}

/**
 * Harness files every automation role reads but none may change. The
 * OpenCode profile denies writes to them after the e2e/web grant, the
 * permission config denies them, the verify gate hashes them, and the spec
 * lint does not scan them as agent-written helpers.
 */
export const PROTECTED_WEB_HARNESS_FILES = [
  'e2e/web/support.ts',
  'e2e/web/playwright.config.ts',
  'e2e/web/playwright.config.mjs',
  'e2e/web/README.md',
] as const;

export function buildOpenCodeSandboxProfile(opts: SandboxProfileOptions): string {
  // canonical() below resolves links, so a granted workspace path that is a
  // link (or sits under one) would grant its target instead. Refuse first.
  assertNoWorkspaceSymlinkEscape(opts.workspaceDir, [
    ...(opts.workspaceReadSubpaths ?? []),
    ...(opts.workspaceReadLiterals ?? []),
    ...(opts.workspaceWriteSubpaths ?? []),
    ...(opts.workspaceWriteLiterals ?? []),
  ]);
  const home = canonical(os.homedir());
  const ws = canonical(opts.workspaceDir);
  const ctrl = canonical(opts.controlDir);
  const jobTmp = canonical(opts.jobTmpDir);
  const ocHome = canonical(opts.opencodeHomeDir);
  const repoRoot = canonical(ROOT);
  const hostTmpDir = canonical(process.env.TMPDIR ?? os.tmpdir());

  const narrowedReads = opts.workspaceReadSubpaths !== undefined || opts.workspaceReadLiterals !== undefined;
  const narrowedWrites = opts.workspaceWriteSubpaths !== undefined || opts.workspaceWriteLiterals !== undefined;
  const readSubpaths = new Set<string>([
    ...(narrowedReads ? [] : [ws]),
    jobTmp,
    ocHome,
    ...(opts.workspaceReadSubpaths ?? []).map(canonical),
    ...(opts.extraReadSubpaths ?? []).map(canonical),
  ]);
  const readLiterals = new Set<string>((opts.workspaceReadLiterals ?? []).map(canonical));
  const writeSubpaths = new Set<string>([
    ...(narrowedWrites ? [] : [ws]),
    jobTmp,
    ocHome,
    ...(opts.workspaceWriteSubpaths ?? []).map(canonical),
    ...(opts.extraWriteSubpaths ?? []).map(canonical),
  ]);
  const writeLiterals = new Set<string>((opts.workspaceWriteLiterals ?? []).map(canonical));

  if (opts.allowNodeModulesAndPlaywright) {
    readSubpaths.add(canonical(path.join(repoRoot, 'node_modules')));
    readSubpaths.add(canonical(path.join(home, 'Library', 'Caches', 'ms-playwright')));
  }
  const nodePrefix = nodeToolchainReadSubpath(home);
  if (nodePrefix) readSubpaths.add(nodePrefix);

  // Metadata-only traversal along ancestors (cannot list or read sibling files)
  const metaLiterals = new Set<string>();
  metaLiterals.add(ws);
  for (const sub of [...readSubpaths, ...writeSubpaths]) {
    metaLiterals.add(sub);
    for (const anc of ancestorLiterals(sub)) metaLiterals.add(anc);
  }
  for (const literal of [...readLiterals, ...writeLiterals]) {
    for (const anc of ancestorLiterals(literal)) metaLiterals.add(anc);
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
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-write* (literal "/dev/tty"))',
    '(allow file-write* (literal "/dev/dtracehelper"))',
    '(allow file-write* (subpath "/dev/fd"))',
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
    ...(narrowedReads ? [`(deny file-read* (subpath "${escapeSb(ws)}"))`] : []),
    ...(narrowedWrites ? [`(deny file-write* (subpath "${escapeSb(ws)}"))`] : []),
    // Allow stat/realpath traversal on ancestor components only (no listing, no reading),
    // plus file-read-data on the workspace root literal so uv_cwd()/process.cwd() works
    // in Bun/OpenCode; it shows top-level entry names only, never their contents.
    ...[...metaLiterals].sort().map((lit) => `(allow file-read-metadata (literal "${escapeSb(lit)}"))`),
    ...(narrowedReads ? [`(allow file-read-data (literal "${escapeSb(ws)}"))`] : []),
    // Allow reading strictly whitelisted subpaths (workspace, this job's own temp dir, this job's isolated OpenCode XDG dir)
    ...[...readSubpaths].sort().map((sub) => `(allow file-read* (subpath "${escapeSb(sub)}"))`),
    ...[...readLiterals].sort().map((literal) => `(allow file-read* (literal "${escapeSb(literal)}"))`),
    // Allow writing strictly whitelisted subpaths
    ...[...writeSubpaths].sort().map((sub) => `(allow file-write* (subpath "${escapeSb(sub)}"))`),
    ...[...writeLiterals].sort().map((literal) => `(allow file-write* (literal "${escapeSb(literal)}"))`),
    // After the e2e/web grant: in Seatbelt the last matching rule wins, so
    // these literals also block unlink and rename over or away from them.
    ...PROTECTED_WEB_HARNESS_FILES.map((rel) => `(deny file-write* (literal "${escapeSb(path.join(ws, ...rel.split('/')))}"))`),
    // The model process may only reach loopback. `allowedLoopbackPorts`
    // narrows this to exact ports for a client that needs no other loopback
    // peer; OpenCode cannot use it (see OpenCodeAdapter).
    '(deny network-outbound)',
    ...(opts.allowLoopback === false
      ? []
      : opts.allowedLoopbackPorts && opts.allowedLoopbackPorts.length > 0
        ? [...new Set(opts.allowedLoopbackPorts)].sort((a, b) => a - b).map((port) =>
            `(allow network-outbound (remote tcp "localhost:${port}"))`,
          )
        : ['(allow network-outbound (remote ip "localhost:*"))']),
    '(deny network-inbound)',
    ...(opts.allowLoopback === false ? [] : ['(allow network-inbound (local ip "localhost:*"))']),
    '(deny network-bind)',
    ...(opts.allowLoopback === false ? [] : ['(allow network-bind (local ip "localhost:*"))']),
  ];

  return lines.join('\n') + '\n';
}

/**
 * The broker's child process has a deliberately different contract from the
 * OpenCode process.  It gets no isolated OpenCode home at all: specs are
 * untrusted code and must not be able to use credentials belonging to the
 * job that launched the broker.
 */
export type RunnerSandboxProfileOptions = {
  workspaceDir: string;
  jobTmpDir: string;
  repoRoot?: string;
  controlDir?: string;
  extraReadSubpaths?: string[];
  extraWriteSubpaths?: string[];
  writeSubpaths?: string[];
  /** true takes away the runner's own result folders in the workspace; default false. */
  readOnlyWorkspace?: boolean;
  denyWriteLiterals?: string[];
  /** false denies loopback too (a jail with no network at all); default true. */
  allowLoopback?: boolean;
};

export function buildRunnerSandboxProfile(opts: RunnerSandboxProfileOptions): string {
  assertNoWorkspaceSymlinkEscape(opts.workspaceDir, [
    path.join(opts.workspaceDir, 'results'),
    path.join(opts.workspaceDir, '.mock-state'),
    path.join(opts.workspaceDir, 'e2e'),
    path.join(opts.workspaceDir, 'e2e', 'web'),
    path.join(opts.workspaceDir, 'e2e', 'web', '.mock-state'),
    ...(opts.writeSubpaths ?? []),
    ...(opts.extraWriteSubpaths ?? []),
  ]);
  const home = canonical(os.homedir());
  const ws = canonical(opts.workspaceDir);
  const jobTmp = canonical(opts.jobTmpDir);
  const repoRoot = canonical(opts.repoRoot ?? ROOT);
  const control = opts.controlDir ? canonical(opts.controlDir) : null;
  const hostTmpDir = canonical(process.env.TMPDIR ?? os.tmpdir());
  const writes = [
    jobTmp,
    ...(opts.readOnlyWorkspace ? [] : [path.join(ws, 'results'), path.join(ws, '.mock-state'), path.join(ws, 'e2e', 'web', '.mock-state')]),
    ...(opts.writeSubpaths ?? []),
    ...(opts.extraWriteSubpaths ?? []),
  ].map(canonical);
  const deniedWrites = (opts.denyWriteLiterals ?? PROTECTED_WEB_HARNESS_FILES.map((rel) =>
    path.join(opts.workspaceDir, ...rel.split('/')),
  )).map(canonical);
  const nodePrefix = nodeToolchainReadSubpath(home);
  const reads = new Set<string>([
    ws,
    jobTmp,
    canonical(path.join(repoRoot, 'node_modules')),
    canonical(path.join(repoRoot, 'runner')),
    canonical(path.join(home, 'Library', 'Caches', 'ms-playwright')),
    ...(nodePrefix ? [nodePrefix] : []),
    ...(opts.extraReadSubpaths ?? []).map(canonical),
    ...writes,
  ]);
  const deniedTemps = new Set(['/private/tmp', '/private/var/tmp', '/private/var/folders', hostTmpDir]);
  const meta = new Set<string>();
  for (const p of [...reads, ...writes]) for (const a of ancestorLiterals(p)) meta.add(a);

  const lines = [
    '(version 1)',
    '(allow default)',
    // Default-deny ALL file writes everywhere on the host, then allow only
    // essential device nodes and this job's explicit write subpaths.
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-write* (literal "/dev/tty"))',
    '(allow file-write* (literal "/dev/dtracehelper"))',
    '(allow file-write* (subpath "/dev/fd"))',
    ...[...deniedTemps].sort().flatMap((dir) => [
      `(deny file-read* (subpath "${escapeSb(dir)}"))`,
    ]),
    `(deny file-read* (subpath "${escapeSb(home)}"))`,
    `(deny file-read* (subpath "${escapeSb(repoRoot)}"))`,
    ...(control
      ? [
          `(deny file-read* (subpath "${escapeSb(control)}"))`,
        ]
      : []),
    ...[...meta].sort().map((p) => `(allow file-read-metadata (literal "${escapeSb(p)}"))`),
    ...[...reads].sort().map((p) => `(allow file-read* (subpath "${escapeSb(p)}"))`),
    ...[...writes].sort().map((p) => `(allow file-write* (subpath "${escapeSb(p)}"))`),
    ...deniedWrites.map((p) => `(deny file-write* (literal "${escapeSb(p)}"))`),
    // The browser and the local stack on loopback are the only network peers.
    // Outbound host UNIX sockets stay denied so jailed specs cannot reach
    // host daemons such as ~/.colima/default/docker.sock.
    '(deny network-outbound)',
    ...(opts.allowLoopback === false ? [] : ['(allow network-outbound (remote ip "localhost:*"))']),
    '(deny network-inbound)',
    ...(opts.allowLoopback === false ? [] : ['(allow network-inbound (local ip "localhost:*"))']),
    '(deny network-bind)',
    ...(opts.allowLoopback === false ? [] : ['(allow network-bind (local ip "localhost:*"))']),
  ];
  return lines.join('\n') + '\n';
}

export function isSandboxExecAvailable(): boolean {
  return process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC_BIN);
}

// When Node itself is installed under $HOME (for example GitHub Actions
// hostedtoolcache or nvm/fnm), Seatbelt's whole-$HOME read deny would block
// spawning `npx` or reading Node's own toolchain. Grant read-only access to
// that specific Node prefix directory only — never to $HOME itself.
function nodeToolchainReadSubpath(home: string): string | null {
  const execReal = canonical(process.execPath);
  if (!execReal.startsWith(`${home}${path.sep}`)) return null;
  const binDir = path.dirname(execReal);
  if (path.basename(binDir) !== 'bin') return null;
  const prefix = path.dirname(binDir);
  if (prefix === home || !prefix.startsWith(`${home}${path.sep}`)) return null;
  return prefix;
}
