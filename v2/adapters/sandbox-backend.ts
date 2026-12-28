// Portable jail (roadmap D2): one JailSpec, three backends.
//
// - seatbelt:  macOS sandbox-exec, using the SBPL profiles in ./sandbox.ts.
// - bwrap:     Linux bubblewrap. An empty read-only root with explicit binds,
//              its own network namespace (no route out), and a UNIX-socket
//              bridge per declared host loopback port.
// - container: Docker or Podman. A read-only root, no capabilities, explicit
//              bind mounts, --network=none plus the same bridge (Linux hosts
//              only), or a named internal network for the two-network layout.
//
// jail-contract.ts runs the same escape attempts against each backend; a
// backend is accepted only when the whole suite passes on it (selfTest()).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { ROOT } from '../../control/lib.ts';
import {
  assertNoWorkspaceSymlinkEscape,
  buildOpenCodeSandboxProfile,
  buildRunnerSandboxProfile,
  isSandboxExecAvailable,
  PROTECTED_WEB_HARNESS_FILES,
  SANDBOX_EXEC_BIN,
} from './sandbox.ts';

export type SandboxBackendName = 'seatbelt' | 'bwrap' | 'container';
export type JailKind = 'agent' | 'runner';
export type JailNetworkMode = 'none' | 'loopback' | 'container-stack' | 'container-agent';

export type JailSpec = {
  kind: JailKind;
  workspaceDir: string;
  controlDir?: string;
  jobTmpDir: string;
  /** The agent's isolated OpenCode home (read/write). Ignored for runners. */
  opencodeHomeDir?: string;
  allowNodeModulesAndPlaywright?: boolean;
  /** Defaults to this repository's root. */
  repoRoot?: string;
  /**
   * Workspace reads, relative to workspaceDir or absolute inside it. A runner
   * always reads the whole workspace; an agent with neither readSubpaths nor
   * readLiterals does too, otherwise it reads only these.
   */
  readSubpaths?: string[];
  readLiterals?: string[];
  /** Trusted host paths outside the workspace: runner code, node_modules, a tool's bin folder. */
  extraReadSubpaths?: string[];
  /** An agent with neither writeSubpaths nor writeLiterals writes the whole workspace. */
  writeSubpaths?: string[];
  writeLiterals?: string[];
  /** Seatbelt lets a runner write its result folders in the workspace unless this is set; the other backends grant only what is listed. */
  readOnlyWorkspace?: boolean;
  /** Files that stay read-only under a writable parent. Default: the web harness files. */
  denyWriteLiterals?: string[];
  /**
   * Host loopback ports the job needs. bwrap and container bridge exactly
   * these (and the egress proxy's port) into the jail; Seatbelt allows every
   * loopback port unless exactLoopbackPorts is set.
   */
  allowedLoopbackPorts?: number[];
  exactLoopbackPorts?: boolean;
  egressProxy?: { host: string; port: number; authToken?: string } | null;
  /** Default 'loopback'. 'none' blocks loopback too; container-* need containerNetwork. */
  networkMode?: JailNetworkMode;
  cwd?: string;
  containerNetwork?: string;
};

export type SandboxStdio = Array<'pipe' | 'ignore' | 'inherit'>;

export interface SandboxBackend {
  readonly name: SandboxBackendName;
  isAvailable(): boolean;
  spawn(job: JailSpec, cmd: string, args: string[], env: NodeJS.ProcessEnv, stdio?: SandboxStdio): ChildProcess;
  selfTest(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Child tracking: timeouts, signals and process exit stop every jailed child
// and whatever it leaves behind (a container whose CLI exited, bridges, files).

export type SandboxChildTeardown = {
  /** Synchronous best effort, used on timeouts, signals and process exit. */
  stop?: (signal: NodeJS.Signals) => void;
  /** Runs once after the host process closed, before runSandboxedCommand resolves. */
  afterClose?: () => Promise<void> | void;
};

type TrackedChild = { child: ChildProcess; teardown: SandboxChildTeardown; closed: boolean };

const trackedChildren = new Map<ChildProcess, TrackedChild>();
const settledChildren = new WeakMap<ChildProcess, Promise<void>>();
const HOOK_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
let processHooks: { exit: () => void; signals: Map<NodeJS.Signals, () => void> } | null = null;

function stopTracked(entry: TrackedChild, signal: NodeJS.Signals): void {
  if (!entry.closed) {
    try { killProcessTree(entry.child, signal); } catch { /* already gone */ }
  }
  try { entry.teardown.stop?.(signal); } catch { /* best effort */ }
}

function installProcessHooks(): void {
  if (processHooks) return;
  const exit = (): void => {
    for (const entry of trackedChildren.values()) stopTracked(entry, 'SIGKILL');
  };
  const signals = new Map<NodeJS.Signals, () => void>();
  for (const signal of HOOK_SIGNALS) {
    const handler = (): void => {
      // A library does not decide how its host process shuts down. When other
      // listeners exist they own shutdown (and the exit hook kills what is
      // left); when this is the only listener, keep the default behaviour:
      // stop the jails, then die by the same signal.
      const sole = process.listenerCount(signal) === 1;
      for (const entry of [...trackedChildren.values()]) stopTracked(entry, sole ? 'SIGKILL' : 'SIGTERM');
      if (sole) {
        uninstallProcessHooks();
        process.kill(process.pid, signal);
      }
    };
    signals.set(signal, handler);
    process.on(signal, handler);
  }
  process.on('exit', exit);
  processHooks = { exit, signals };
}

function uninstallProcessHooks(): void {
  if (!processHooks) return;
  process.removeListener('exit', processHooks.exit);
  for (const [signal, handler] of processHooks.signals) process.removeListener(signal, handler);
  processHooks = null;
}

/** The number of SIGINT/SIGTERM/SIGHUP/exit hooks this module holds (tests). */
export function sandboxProcessHookCount(): number {
  return processHooks ? processHooks.signals.size + 1 : 0;
}

/**
 * Registers a jailed host process. Backends call it from spawn(); the hooks
 * stay installed only while a tracked child is alive.
 */
export function trackSandboxChild(child: ChildProcess, teardown: SandboxChildTeardown = {}): void {
  if (settledChildren.has(child)) return;
  const entry: TrackedChild = { child, teardown, closed: false };
  trackedChildren.set(child, entry);
  installProcessHooks();
  const settled = new Promise<void>((resolve) => {
    const end = (): void => {
      if (entry.closed) return;
      entry.closed = true;
      Promise.resolve()
        .then(() => teardown.afterClose?.())
        .catch(() => { /* best effort */ })
        .finally(() => {
          trackedChildren.delete(child);
          if (trackedChildren.size === 0) uninstallProcessHooks();
          resolve();
        });
    };
    child.once('close', end);
    // 'error' also fires when a signal cannot be delivered to a live child.
    child.on('error', () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) end();
    });
  });
  settledChildren.set(child, settled);
}

/** Resolves after the child closed and its backend finished cleaning up. */
export function sandboxSettled(child: ChildProcess): Promise<void> {
  return settledChildren.get(child) ?? Promise.resolve();
}

export function stopSandboxChild(child: ChildProcess, signal: NodeJS.Signals): void {
  const entry = trackedChildren.get(child);
  if (entry) stopTracked(entry, signal);
  else killProcessTree(child, signal);
}

export function killProcessTree(childOrPid: ChildProcess | number, signal: NodeJS.Signals = 'SIGTERM'): void {
  const pid = typeof childOrPid === 'number' ? childOrPid : childOrPid.pid;
  if (!pid) return;
  if (process.platform === 'darwin' || process.platform === 'linux') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    // Not a process-group leader (spawned without `detached`). A bare pid may
    // already belong to another process; a ChildProcess knows it exited.
    if (typeof childOrPid === 'number') return;
  }
  try {
    if (typeof childOrPid === 'number') process.kill(pid, signal);
    else childOrPid.kill(signal);
  } catch { /* already exited */ }
}

export type SandboxedCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  timedOutBy?: 'wall' | 'idle';
};

export function runSandboxedCommand(
  backend: SandboxBackend,
  job: JailSpec,
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs?: number; idleTimeoutMs?: number; graceMs?: number } = {},
): Promise<SandboxedCommandResult> {
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const idleTimeoutMs = opts.idleTimeoutMs && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : undefined;
  const graceMs = opts.graceMs ?? 3_000;
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = backend.spawn(job, cmd, args, env);
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), timedOut: false });
      return;
    }
    trackSandboxChild(child); // no-op when the backend already tracked it
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timedOutBy: 'wall' | 'idle' | undefined;
    let finished = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const stopTimedOut = (by: 'wall' | 'idle'): void => {
      if (finished || timedOut) return;
      timedOut = true;
      timedOutBy = by;
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      stopSandboxChild(child, 'SIGTERM');
      graceTimer = setTimeout(() => stopSandboxChild(child, 'SIGKILL'), graceMs);
      graceTimer.unref();
    };
    const timer = setTimeout(() => stopTimedOut('wall'), timeoutMs);
    const resetIdle = (): void => {
      if (idleTimeoutMs === undefined || finished || timedOut) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stopTimedOut('idle'), idleTimeoutMs);
    };
    resetIdle();
    const finish = (status: number | null, error?: Error): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (graceTimer) clearTimeout(graceTimer);
      // A container whose CLI exited on SIGTERM can still be running: the
      // backend's afterClose removes it before this promise resolves.
      void sandboxSettled(child).then(() => resolve({
        status,
        stdout,
        stderr: error ? `${stderr}\n${error.message}`.trim() : stderr,
        timedOut,
        ...(timedOutBy ? { timedOutBy } : {}),
      }));
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; resetIdle(); });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; resetIdle(); });
    child.once('error', (error) => finish(127, error));
    child.once('close', (code) => finish(code));
  });
}

// Loaded lazily: the suite itself imports this module.
async function runContractSuite(backend: SandboxBackend): Promise<void> {
  const { runJailContractSuite } = await import('./jail-contract.ts');
  await runJailContractSuite(backend);
}

// ---------------------------------------------------------------------------
// Paths and the job model

function pathWithin(root: string, target: string): boolean {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
}

/** realpath of the nearest existing ancestor, plus the rest of the path. */
function realish(p: string): string {
  const abs = path.resolve(p);
  try { return fs.realpathSync(abs); } catch { /* not there yet */ }
  const parent = path.dirname(abs);
  return parent === abs ? abs : path.join(realish(parent), path.basename(abs));
}

function existing(p: string): boolean {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

function ensureDirectory(p: string): void {
  fs.mkdirSync(p, { recursive: true });
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function playwrightCachePaths(): string[] {
  return unique([
    ...(process.env.PLAYWRIGHT_BROWSERS_PATH && path.isAbsolute(process.env.PLAYWRIGHT_BROWSERS_PATH)
      ? [process.env.PLAYWRIGHT_BROWSERS_PATH]
      : []),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ]);
}

type NormalizedJob = {
  kind: JailKind;
  workspaceDir: string;
  jobTmpDir: string;
  controlDir?: string;
  opencodeHomeDir?: string;
  repoRoot: string;
  cwd: string;
  allowNodeModulesAndPlaywright: boolean;
  narrowedReads: boolean;
  narrowedWrites: boolean;
  reads: string[];
  readFiles: string[];
  extraReads: string[];
  writes: string[];
  writeFiles: string[];
  denied: string[];
  network: JailNetworkMode;
  loopbackPorts: number[];
};

const NETWORK_MODES: JailNetworkMode[] = ['none', 'loopback', 'container-stack', 'container-agent'];

function normalizeJob(job: JailSpec): NormalizedJob {
  const workspaceDir = path.resolve(job.workspaceDir);
  const inWorkspace = (value: string): string => path.resolve(workspaceDir, value);
  const network = job.networkMode ?? 'loopback';
  if (!NETWORK_MODES.includes(network)) throw new Error(`unknown jail network mode "${String(network)}"`);
  const ports = [...(job.allowedLoopbackPorts ?? [])];
  if (job.egressProxy && ['127.0.0.1', 'localhost', '::1'].includes(job.egressProxy.host)) ports.push(job.egressProxy.port);
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`invalid loopback port ${String(port)}`);
  }
  return {
    kind: job.kind,
    workspaceDir,
    jobTmpDir: path.resolve(job.jobTmpDir),
    controlDir: job.controlDir ? path.resolve(job.controlDir) : undefined,
    opencodeHomeDir: job.opencodeHomeDir ? path.resolve(job.opencodeHomeDir) : undefined,
    repoRoot: path.resolve(job.repoRoot ?? ROOT),
    cwd: path.resolve(job.cwd ?? workspaceDir),
    allowNodeModulesAndPlaywright: job.allowNodeModulesAndPlaywright ?? false,
    narrowedReads: job.readSubpaths !== undefined || job.readLiterals !== undefined,
    narrowedWrites: job.writeSubpaths !== undefined || job.writeLiterals !== undefined,
    reads: (job.readSubpaths ?? []).map(inWorkspace),
    readFiles: (job.readLiterals ?? []).map(inWorkspace),
    extraReads: (job.extraReadSubpaths ?? []).map(inWorkspace),
    writes: (job.writeSubpaths ?? []).map(inWorkspace),
    writeFiles: (job.writeLiterals ?? []).map(inWorkspace),
    denied: (job.denyWriteLiterals ?? PROTECTED_WEB_HARNESS_FILES.map((rel) => path.join(workspaceDir, ...rel.split('/'))))
      .map(inWorkspace),
    network,
    loopbackPorts: unique(ports).sort((a, b) => a - b),
  };
}

function assertSafeJobPaths(n: NormalizedJob): void {
  try {
    if (fs.lstatSync(n.workspaceDir).isSymbolicLink()) {
      throw new Error(`refusing symlink workspace root: ${n.workspaceDir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  assertNoWorkspaceSymlinkEscape(n.workspaceDir, [
    n.workspaceDir,
    ...n.reads,
    ...n.readFiles,
    ...n.extraReads,
    ...n.writes,
    ...n.writeFiles,
    ...n.denied,
  ]);
}

// ---------------------------------------------------------------------------
// Mount policy and plan (bwrap and container)

type MountPolicy = {
  workspace: string;
  own: string[];
  control: string | null;
  repo: string;
  caches: string[];
  home: string;
  tmpRoots: string[];
};

function mountPolicy(n: NormalizedJob): MountPolicy {
  return {
    workspace: realish(n.workspaceDir),
    own: [n.workspaceDir, n.jobTmpDir, ...(n.kind === 'agent' && n.opencodeHomeDir ? [n.opencodeHomeDir] : [])].map(realish),
    control: n.controlDir ? realish(n.controlDir) : null,
    repo: realish(n.repoRoot),
    caches: playwrightCachePaths().map(realish),
    home: realish(os.homedir()),
    tmpRoots: unique([os.tmpdir(), '/tmp', '/var/tmp'].map(realish)),
  };
}

function sensitiveRoots(policy: MountPolicy): Array<[string, string]> {
  return [
    ['$HOME', policy.home],
    ...policy.tmpRoots.map((tmp): [string, string] => ['a shared temp root', tmp]),
    ['the repository root', policy.repo],
    ...(policy.control ? [['the control folder', policy.control] as [string, string]] : []),
  ];
}

/**
 * A declared host path may be bound into a Linux jail only when it exposes
 * nothing the contract protects. Throws (never drops silently) otherwise and
 * returns the real path to bind.
 */
function mountableHostPath(policy: MountPolicy, value: string, label: string): string {
  const target = realish(value);
  const refuse = (why: string): never => {
    throw new Error(`refusing to mount ${label} ${value} into the jail: ${why}`);
  };
  if (target === '/') refuse('it is the host root');
  for (const [name, root] of sensitiveRoots(policy)) {
    if (pathWithin(target, root)) refuse(`it would expose ${name} (${root})`);
  }
  if (target !== policy.workspace && pathWithin(target, policy.workspace)) refuse('it would expose folders beside the workspace');
  if (policy.own.some((own) => pathWithin(own, target))) return target;
  if (policy.control && pathWithin(policy.control, target)) refuse('it is inside the control folder');
  if (pathWithin(policy.repo, target)) return target;
  if (policy.caches.some((cache) => pathWithin(cache, target))) return target;
  if (policy.tmpRoots.some((tmp) => tmp !== policy.home && pathWithin(tmp, target))) return target;
  if (pathWithin(policy.home, target)) refuse('it is inside $HOME');
  // Anything else is a dedicated folder: a per-job mkdtemp folder under a
  // temp root (never the root itself, checked above) or a host tool path.
  return target;
}

type MountMode = 'ro' | 'rw';
export type JailMount = { host: string; guest: string; mode: MountMode };
type MountRank = 0 | 1 | 2; // read < write < read-only overlay
/** pinned: always mounted as given (the bridge socket folder). */
type MountEntry = { host: string; guests: string[]; rank: MountRank; pinned?: boolean };

const SYSTEM_PREFIXES = ['/usr/', '/bin/', '/sbin/', '/lib/', '/lib32/', '/lib64/', '/libx32/'];

function guestPaths(value: string, host: string): string[] {
  return unique([path.resolve(value), host]);
}

function planJobMounts(
  n: NormalizedJob,
  policy: MountPolicy,
  runtimeEntries: MountEntry[],
): { mounts: JailMount[]; createdFiles: string[] } {
  const entries: MountEntry[] = [];
  const createdFiles: string[] = [];
  const add = (value: string, rank: MountRank, label: string, create?: 'dir' | 'file'): void => {
    const host = mountableHostPath(policy, value, label);
    if (create === 'dir') {
      ensureDirectory(host);
    } else if (create === 'file') {
      if (!existing(host)) {
        // bwrap and Docker bind only existing files. An empty file this
        // backend created is removed after the run if the job left it empty.
        ensureDirectory(path.dirname(host));
        fs.writeFileSync(host, '', { flag: 'wx' });
        createdFiles.push(host);
      }
    } else if (!existing(host)) {
      return;
    }
    entries.push({ host, guests: guestPaths(value, host), rank });
  };
  const reads = n.kind === 'agent' && n.narrowedReads
    ? [...n.reads, ...n.readFiles]
    : [n.workspaceDir, ...n.reads, ...n.readFiles];
  for (const p of reads) add(p, 0, 'read path');
  for (const p of n.extraReads) add(p, 0, 'extra read path');
  if (n.allowNodeModulesAndPlaywright) {
    add(path.join(n.repoRoot, 'node_modules'), 0, 'node_modules');
    for (const cache of playwrightCachePaths()) add(cache, 0, 'Playwright cache');
  }
  add(n.jobTmpDir, 1, 'job temp folder', 'dir');
  if (n.kind === 'agent' && n.opencodeHomeDir) add(n.opencodeHomeDir, 1, 'OpenCode home', 'dir');
  if (n.kind === 'agent' && !n.narrowedWrites) add(n.workspaceDir, 1, 'workspace');
  for (const p of n.writes) add(p, 1, 'write path', 'dir');
  for (const p of n.writeFiles) add(p, 1, 'write file', 'file');
  for (const p of n.denied) add(p, 2, 'read-only file');
  entries.push(...runtimeEntries);
  return { mounts: resolveMounts(entries), createdFiles };
}

/**
 * One mount per guest path (Docker rejects duplicate targets), highest rank
 * wins, parents before children (bwrap stacks mounts in order).
 */
function resolveMounts(entries: MountEntry[]): JailMount[] {
  const writes = entries.filter((e) => e.rank === 1).map((e) => e.host);
  const kept = entries.filter((e) => {
    if (e.pinned) return true;
    // A read under a writable path would make that part read-only; the write
    // already exposes it.
    if (e.rank === 0) return !writes.some((w) => pathWithin(w, e.host));
    // A read-only overlay exists only to protect a file under a writable
    // parent; elsewhere it would expose a file the job may not read.
    if (e.rank === 2) return writes.some((w) => pathWithin(w, e.host));
    return true;
  });
  const byGuest = new Map<string, JailMount & { rank: MountRank }>();
  for (const e of kept) {
    for (const guest of e.guests) {
      const previous = byGuest.get(guest);
      if (!previous || e.rank > previous.rank) {
        byGuest.set(guest, { host: e.host, guest, mode: e.rank === 1 ? 'rw' : 'ro', rank: e.rank });
      }
    }
  }
  const depth = (p: string): number => p.split(path.sep).length;
  return [...byGuest.values()]
    .sort((a, b) => depth(a.guest) - depth(b.guest) || a.guest.localeCompare(b.guest))
    .map(({ host, guest, mode }) => ({ host, guest, mode }));
}

// ---------------------------------------------------------------------------
// Host commands and the host Node runtime inside a jail

/** Lets tests describe host files that do not exist on this machine. */
export type HostPathView = { realpath: (p: string) => string | null };

const HOST_PATHS: HostPathView = {
  realpath: (p) => {
    try { return fs.realpathSync(p); } catch { return null; }
  },
};

const NODE_TOOLS = new Set(['node', 'npm', 'npx', 'corepack']);

function isHostNode(cmd: string, nodePath = process.execPath): boolean {
  if (path.basename(cmd) === 'node') return true;
  return path.isAbsolute(cmd) && realish(cmd) === realish(nodePath);
}

/** `<...>/lib/node_modules/<pkg>` (or `@scope/pkg`) that holds a file, else null. */
function nodePackageRoot(file: string): string | null {
  const marker = `${path.sep}lib${path.sep}node_modules${path.sep}`;
  const at = file.indexOf(marker);
  if (at < 0) return null;
  const rest = file.slice(at + marker.length).split(path.sep);
  const depth = rest[0]?.startsWith('@') ? 2 : 1;
  if (rest.length <= depth || rest.slice(0, depth).some((part) => part === '')) return null;
  return file.slice(0, at + marker.length) + rest.slice(0, depth).join(path.sep);
}

type CommandPlan = { command: string; entries: MountEntry[] };

/**
 * How a jail runs an absolute host command. Under `shared` (folders the jail
 * already has: host /usr for bwrap, the image's base OS for a container) it
 * runs as given. A JS launcher inside an npm package (an npm-global CLI such
 * as `<prefix>/bin/opencode`) runs by its real path with its whole package
 * bound, so its relative requires resolve. Any other command is bound alone.
 */
function hostCommandPlan(cmd: string, shared: string[], view: HostPathView): CommandPlan {
  if (!path.isAbsolute(cmd)) return { command: cmd, entries: [] };
  const lexical = path.resolve(cmd);
  if (shared.some((prefix) => lexical.startsWith(prefix))) return { command: cmd, entries: [] };
  const real = view.realpath(lexical);
  if (real === null) throw new Error(`cannot run ${cmd} in the jail: it does not exist on the host`);
  if (shared.some((prefix) => real.startsWith(prefix))) return { command: real, entries: [] };
  const pkg = nodePackageRoot(real);
  if (pkg) return { command: real, entries: [{ host: pkg, guests: [pkg], rank: 0 }] };
  return { command: cmd, entries: [{ host: real, guests: guestPaths(lexical, real), rank: 0 }] };
}

/**
 * True when a Node install prefix must not be bound whole: `$HOME/.local`, a
 * parent of a folder holding user data or credentials (XDG folders,
 * ~/.opencode, $HOME, the workspace, a temp root, the repository or control
 * folder), or a prefix inside the repository, control folder, workspace or a
 * temp root.
 */
function nodePrefixNeedsNarrowMounts(prefix: string, policy: MountPolicy): boolean {
  if (prefix === path.join(policy.home, '.local')) return true;
  const userData = [
    ...['.cache', '.config', path.join('.local', 'share'), path.join('.local', 'state'), '.opencode'].map((rel) => path.join(policy.home, rel)),
    ...['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']
      .map((key) => process.env[key])
      .filter((value): value is string => Boolean(value) && path.isAbsolute(value as string))
      .map(realish),
  ];
  const exposes = [...userData, ...sensitiveRoots(policy).map(([, root]) => root), policy.workspace];
  if (exposes.some((dir) => pathWithin(prefix, dir))) return true;
  const inside = [policy.control, policy.repo, policy.workspace, ...policy.tmpRoots];
  return inside.some((root) => root !== null && pathWithin(root, prefix));
}

type BwrapSymlink = { target: string; link: string };
type NodeRuntime = { entries: MountEntry[]; symlinks: BwrapSymlink[]; pathDir: string | null };

/**
 * Host Node inside bwrap. An isolated single-version prefix (nvm, fnm, volta,
 * asdf, a CI tool cache) is bound whole: npm, npx and global CLIs live there.
 * A shared prefix gets Node, the npm and corepack packages, and npm/npx/
 * corepack recreated as symlinks: npx-cli.js requires ../lib/cli.js from its
 * own path, which a file bind at bin/npx would break.
 */
function bwrapNodeRuntime(nodePath: string, policy: MountPolicy): NodeRuntime {
  const nodeLexical = path.resolve(nodePath);
  const nodeReal = realish(nodeLexical);
  // Host /usr is shared with the jail already.
  if (SYSTEM_PREFIXES.some((prefix) => nodeReal.startsWith(prefix))) {
    return { entries: [], symlinks: [], pathDir: path.dirname(nodeLexical) };
  }
  const nodeFile: MountEntry = { host: nodeReal, guests: guestPaths(nodeLexical, nodeReal), rank: 0 };
  const binDir = path.dirname(nodeReal);
  const prefix = path.dirname(binDir);
  if (path.basename(binDir) !== 'bin' || prefix === '/') {
    return { entries: [nodeFile], symlinks: [], pathDir: path.dirname(nodeLexical) };
  }
  if (!nodePrefixNeedsNarrowMounts(prefix, policy)) {
    const lexicalPrefix = path.dirname(path.dirname(nodeLexical));
    const guests = realish(lexicalPrefix) === prefix ? guestPaths(lexicalPrefix, prefix) : [prefix];
    return { entries: [{ host: prefix, guests, rank: 0 }, nodeFile], symlinks: [], pathDir: path.dirname(nodeLexical) };
  }
  const entries: MountEntry[] = [nodeFile];
  for (const pkg of ['npm', 'corepack']) {
    const dir = path.join(prefix, 'lib', 'node_modules', pkg);
    if (existing(dir)) entries.push({ host: realish(dir), guests: guestPaths(dir, realish(dir)), rank: 0 });
  }
  const symlinks: BwrapSymlink[] = [];
  for (const name of ['npm', 'npx', 'corepack']) {
    const link = path.join(binDir, name);
    try {
      if (fs.lstatSync(link).isSymbolicLink()) symlinks.push({ target: fs.readlinkSync(link), link });
    } catch { /* not installed */ }
  }
  // The links exist under the real bin folder only.
  return { entries, symlinks, pathDir: binDir };
}

type BwrapRuntime = NodeRuntime & { command: string };

function bwrapRuntime(cmd: string, usesNode: boolean, nodePath: string, policy: MountPolicy): BwrapRuntime {
  const node: NodeRuntime = usesNode ? bwrapNodeRuntime(nodePath, policy) : { entries: [], symlinks: [], pathDir: null };
  if (isHostNode(cmd, nodePath)) return { ...node, command: cmd };
  const plan = hostCommandPlan(cmd, SYSTEM_PREFIXES, HOST_PATHS);
  return { ...node, entries: [...node.entries, ...plan.entries], command: plan.command };
}

// Base OS folders a container image brings itself; /usr/local is not one.
const CONTAINER_BASE_OS_PREFIXES = [
  '/bin/', '/sbin/', '/usr/bin/', '/usr/sbin/', '/lib/', '/lib32/', '/lib64/', '/libx32/',
  '/usr/lib/', '/usr/lib32/', '/usr/lib64/', '/usr/libexec/',
];
// The image's own Node tools: a host copy is never bound over them.
const IMAGE_NODE_PATHS = [
  ...['node', 'npm', 'npx', 'corepack'].map((name) => `/usr/local/bin/${name}`),
  '/usr/local/lib/node_modules/npm',
  '/usr/local/lib/node_modules/corepack',
];

export type ContainerCommandPlan = { command: string; mounts: Array<{ host: string; guests: string[] }> };

/**
 * How a container runs a host command. Host Node (any absolute node, npm, npx
 * or corepack) becomes the image's tool: the host build may be for another OS
 * or libc. Base OS commands are the image's own. Anything else, /usr/local
 * included, is bound from the host (an npm-global CLI with its whole package);
 * a missing command fails here with its path instead of a bare ENOENT later.
 */
export function planContainerCommand(cmd: string, opts: { hostNode?: boolean; view?: HostPathView } = {}): ContainerCommandPlan {
  if (opts.hostNode) return { command: 'node', mounts: [] };
  if (path.isAbsolute(cmd) && NODE_TOOLS.has(path.basename(cmd))) return { command: path.basename(cmd), mounts: [] };
  const plan = hostCommandPlan(cmd, CONTAINER_BASE_OS_PREFIXES, opts.view ?? HOST_PATHS);
  const overlaysImageNode = (guest: string): boolean =>
    IMAGE_NODE_PATHS.some((image) => pathWithin(image, guest) || pathWithin(guest, image));
  if (plan.entries.some((entry) => entry.guests.some(overlaysImageNode))) return { command: plan.command, mounts: [] };
  return { command: plan.command, mounts: plan.entries.map(({ host, guests }) => ({ host, guests })) };
}

// ---------------------------------------------------------------------------
// Environment

const SECRET_ENV_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|COOKIE|API_?KEY|ACCESS_KEY|PRIVATE_KEY|AUTH)(?:_|$)|_KEY$/i;
// Runner-only test accounts are exposed under neutral QA_ACTOR_* names.
// They pass through jailEnvironment only when the caller explicitly allows
// actor credentials (the runner jail); agent jails and workers always strip
// them (cleanSubscriptionEnv strips them even earlier).
const ACTOR_ENV_NAME = /^QA_ACTOR_[A-Z0-9_]+_(?:USER|SECRET)$/;

/**
 * The environment a jailed process receives: the caller's env without
 * secret-named variables (GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY, SSH_AUTH_SOCK,
 * ...). Per-job values such as HTTPS_PROXY or OPENCODE_CONFIG_CONTENT carry
 * their job tokens in values under neutral names and pass through.
 */
export function jailEnvironment(
  env: NodeJS.ProcessEnv,
  opts: { allowActorEnv?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^QA_TEST_CRED_/.test(key) || /^QA_KEY_/.test(key)) continue;
    if (ACTOR_ENV_NAME.test(key)) {
      if (opts.allowActorEnv === true) out[key] = value;
      continue;
    }
    if (SECRET_ENV_NAME.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * A bwrap jail's environment: jailEnvironment(), and when the jail runs host
 * Node, Node's bin folder first on PATH, so `npx` and `npm` are the ones that
 * belong to that Node and not a distro copy in /usr/bin.
 */
export function bwrapEnvironment(
  env: NodeJS.ProcessEnv,
  nodeBinDir: string | null,
  opts: { allowActorEnv?: boolean } = {},
): Record<string, string> {
  const out = jailEnvironment(env, opts);
  if (nodeBinDir) {
    const rest = (out.PATH ?? '').split(path.delimiter).filter((dir) => dir !== '' && path.resolve(dir) !== nodeBinDir);
    out.PATH = [nodeBinDir, ...rest].join(path.delimiter);
  }
  return out;
}

/** --env-file text: no PATH (the image's applies), one KEY=VALUE per line. */
export function containerEnvFileText(
  env: NodeJS.ProcessEnv,
  opts: { allowActorEnv?: boolean } = {},
): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(jailEnvironment(env, opts))) {
    if (key === 'PATH' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (/[\r\n\0]/.test(value)) throw new Error(`environment variable ${key} contains a line break; a container env file cannot carry it`);
    lines.push(`${key}=${value}`);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

// ---------------------------------------------------------------------------
// Loopback bridge: bwrap and --network=none containers have their own network
// namespace, so host loopback is unreachable. For each declared port a host
// listener on a UNIX socket forwards to the host's 127.0.0.1:<port>, and a
// launcher inside the jail listens on 127.0.0.1:<port> (and ::1) and forwards
// to that socket. Undeclared ports stay unreachable.
//
// The sockets live in a private host folder outside every writable mount,
// mounted read-only: the jail can connect() to them (that needs no write
// access to the mount) but cannot remove, replace or redirect them.
//
// Both relays keep each TCP direction apart (allowHalfOpen): pipe() passes an
// end of stream on only after the bytes before it are written, so a slow
// reader gets the whole reply and a client that half-closes still gets its
// answer. Only an error tears both sockets down at once.

export type LoopbackBridge = { port: number; socket: string };

const MAX_UNIX_SOCKET_PATH = 100;

export const LOOPBACK_LAUNCHER = String.raw`
const net = require('node:net');
const { spawn } = require('node:child_process');
const bridges = JSON.parse(process.argv[1]);
const [cmd, ...args] = process.argv.slice(2);
const servers = [];
const forward = (socketPath) => (client) => {
  const upstream = net.connect({ path: socketPath, allowHalfOpen: true });
  const destroy = () => { client.destroy(); upstream.destroy(); };
  client.on('error', destroy); upstream.on('error', destroy);
  client.on('close', (hadError) => { if (hadError) destroy(); });
  upstream.on('close', (hadError) => { if (hadError) destroy(); });
  client.pipe(upstream); upstream.pipe(client);
};
const listen = (port, host, socketPath) => new Promise((resolve, reject) => {
  const server = net.createServer({ allowHalfOpen: true }, forward(socketPath));
  server.once('error', reject);
  server.listen({ port, host }, () => { servers.push(server); resolve(); });
});
(async () => {
  for (const bridge of bridges) {
    await listen(bridge.port, '127.0.0.1', bridge.socket);
    await listen(bridge.port, '::1', bridge.socket).catch(() => {});
  }
  const child = spawn(cmd, args, { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('error', (error) => { console.error('loopback bridge: ' + error.message); process.exit(127); });
  child.on('exit', (code, signal) => {
    for (const server of servers) server.close();
    process.exit(code ?? 128 + (require('node:os').constants.signals[signal] ?? 0));
  });
})().catch((error) => { console.error('loopback bridge: ' + error.message); process.exit(70); });
`;

type OpenBridges = { bridges: LoopbackBridge[]; close: () => Promise<void>; closeSync: () => void };

function removeTree(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function openLoopbackBridges(n: NormalizedJob): OpenBridges {
  if (n.network !== 'loopback' || n.loopbackPorts.length === 0) {
    return { bridges: [], close: async () => {}, closeSync: () => {} };
  }
  // Never under the job's temp folder or any other writable mount (see above).
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-lb-')));
  const opened: ProxyBridge[] = [];
  const bridges: LoopbackBridge[] = [];
  try {
    fs.chmodSync(dir, 0o700);
    for (const port of n.loopbackPorts) {
      const socket = path.join(dir, `${port}.sock`);
      if (Buffer.byteLength(socket) > MAX_UNIX_SOCKET_PATH) {
        throw new Error(`loopback bridge socket path is too long (${socket}); use a shorter TMPDIR`);
      }
      opened.push(createProxyUnixBridge('127.0.0.1', port, socket));
      bridges.push({ port, socket });
    }
  } catch (error) {
    for (const bridge of opened) bridge.closeSync();
    removeTree(dir);
    throw error;
  }
  return {
    bridges,
    close: async () => {
      try {
        await Promise.all(opened.map((bridge) => bridge.close()));
      } finally {
        removeTree(dir);
      }
    },
    closeSync: () => {
      for (const bridge of opened) bridge.closeSync();
      removeTree(dir);
    },
  };
}

/**
 * The folders holding the bridge sockets, mounted read-only into the jail.
 * Pinned: kept read-only even under a writable mount, and never routed
 * through mountableHostPath (the host temp root may sit under $HOME).
 */
function bridgeSocketEntries(bridges: LoopbackBridge[]): MountEntry[] {
  return unique(bridges.map((bridge) => path.dirname(path.resolve(bridge.socket)))).map((dir) => {
    const host = realish(dir);
    return { host, guests: guestPaths(dir, host), rank: 2, pinned: true };
  });
}

function jailCommand(cmd: string, args: string[], bridges: LoopbackBridge[], launcherNode: string): string[] {
  if (bridges.length === 0) return [cmd, ...args];
  return [launcherNode, '-e', LOOPBACK_LAUNCHER, '--', JSON.stringify(bridges), cmd, ...args];
}

function removeCreatedEmptyFiles(files: string[]): void {
  for (const file of files) {
    try {
      // A created file's folder was a real path when the file was made; if
      // the jail swapped that folder for a symlink, unlinking would follow it.
      const dir = path.dirname(file);
      if (fs.realpathSync(dir) !== dir) continue;
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.size === 0) fs.unlinkSync(file);
    } catch { /* gone or replaced */ }
  }
}

/** Runs every cleanup step even when an earlier one fails, then rethrows the first failure. */
async function runCleanupSteps(steps: Array<() => unknown>): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}

function runCleanupStepsSync(steps: Array<() => void>): void {
  for (const step of steps) {
    try { step(); } catch { /* best effort: used on signals and process exit */ }
  }
}

// ---------------------------------------------------------------------------
// bwrap

const BWRAP_ETC_FILES = [
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/nsswitch.conf',
  '/etc/host.conf',
  '/etc/passwd',
  '/etc/group',
  '/etc/localtime',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/pki',
  '/etc/alternatives',
  '/etc/fonts',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
];

function bwrapSystemArgs(): string[] {
  const out = ['--ro-bind', '/usr', '/usr'];
  for (const dir of ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(dir); } catch { continue; }
    if (stat.isSymbolicLink()) out.push('--symlink', fs.readlinkSync(dir), dir);
    else if (stat.isDirectory()) out.push('--ro-bind', dir, dir);
  }
  out.push('--dir', '/etc');
  for (const file of BWRAP_ETC_FILES) out.push('--ro-bind-try', file, file);
  return out;
}

function prepareBwrap(
  job: JailSpec,
  cmd: string,
  args: string[],
  bridges: LoopbackBridge[],
  nodePath = process.execPath,
): { args: string[]; createdFiles: string[]; nodeBinDir: string | null } {
  const n = normalizeJob(job);
  assertSafeJobPaths(n);
  if (n.network === 'container-stack' || n.network === 'container-agent') {
    throw new Error(`the bwrap backend has no "${n.network}" network; use the container backend`);
  }
  const policy = mountPolicy(n);
  // The loopback launcher is a Node script too.
  const usesNode = isHostNode(cmd, nodePath) || NODE_TOOLS.has(path.basename(cmd)) || bridges.length > 0;
  // Planned before any folder or file is created for the job.
  const runtime = bwrapRuntime(cmd, usesNode, nodePath, policy);
  const { mounts, createdFiles } = planJobMounts(n, policy, [...runtime.entries, ...bridgeSocketEntries(bridges)]);
  const out = [
    // --unshare-all includes the network: the jail gets its own namespace
    // with only `lo`. Host ports arrive through the loopback bridge.
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--tmpfs', '/',
    '--proc', '/proc',
    '--dev', '/dev',
    ...bwrapSystemArgs(),
  ];
  for (const mount of mounts) out.push(mount.mode === 'rw' ? '--bind' : '--ro-bind', mount.host, mount.guest);
  // Node's npm/npx links in the jail's own (tmpfs) bin folder; a link inside
  // a bound folder already exists there.
  for (const { target, link } of runtime.symlinks) {
    if (!mounts.some((mount) => pathWithin(mount.guest, link))) out.push('--symlink', target, link);
  }
  // The working folder exists even when nothing is mounted at or under it
  // (a no-op when a bind already provides it).
  out.push('--dir', n.cwd);
  // Everything outside the writable binds is read-only, /tmp included (the
  // job's TMPDIR is its own temp folder), as under Seatbelt: a stray write
  // fails instead of landing in memory, also in the folders bwrap created
  // above a mount such as the workspace of a narrowed agent.
  out.push('--remount-ro', '/');
  out.push('--chdir', n.cwd, ...jailCommand(runtime.command, args, bridges, nodePath));
  return { args: out, createdFiles, nodeBinDir: usesNode ? runtime.pathDir : null };
}

/**
 * bwrap argv for a job. Creates declared write folders. `bridges` stands for
 * open loopback bridges; `nodePath` replaces this process's Node (tests).
 */
export function buildBwrapArgs(
  job: JailSpec,
  cmd: string,
  args: string[],
  opts: { bridges?: LoopbackBridge[]; nodePath?: string } = {},
): string[] {
  const prepared = prepareBwrap(job, cmd, args, opts.bridges ?? [], opts.nodePath);
  removeCreatedEmptyFiles(prepared.createdFiles);
  return prepared.args;
}

export type BwrapBackendOptions = { bin?: string };

export class BwrapBackend implements SandboxBackend {
  readonly name = 'bwrap' as const;
  readonly bin: string;
  private availability?: { ok: boolean; reason: string };
  constructor(opts: BwrapBackendOptions = {}) {
    this.bin = opts.bin ?? process.env.QA_BWRAP_BIN ?? 'bwrap';
  }
  /** Why the last availability probe failed, or '' when bwrap works. */
  get unavailableReason(): string {
    this.isAvailable();
    return this.availability?.reason ?? '';
  }
  isAvailable(): boolean {
    if (this.availability) return this.availability.ok;
    if (process.platform !== 'linux') {
      this.availability = { ok: false, reason: 'bwrap runs on Linux only' };
      return false;
    }
    try {
      // A real namespace smoke test: Ubuntu 24.04's AppArmor userns
      // restriction lets `bwrap --version` pass and then fails every jail.
      execFileSync(this.bin, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', 'true'], {
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 10_000,
      });
      this.availability = { ok: true, reason: '' };
    } catch (error) {
      const stderr = String((error as { stderr?: Buffer }).stderr ?? '').trim();
      this.availability = { ok: false, reason: stderr || (error as Error).message };
    }
    return this.availability.ok;
  }
  spawn(job: JailSpec, cmd: string, args: string[], env: NodeJS.ProcessEnv, stdio?: SandboxStdio): ChildProcess {
    const n = normalizeJob(job);
    if (n.network === 'container-stack' || n.network === 'container-agent') {
      throw new Error(`the bwrap backend has no "${n.network}" network; use the container backend`);
    }
    ensureDirectory(n.jobTmpDir);
    const bridges = openLoopbackBridges(n);
    let prepared: ReturnType<typeof prepareBwrap> | undefined;
    let child: ChildProcess;
    try {
      prepared = prepareBwrap(job, cmd, args, bridges.bridges);
      child = spawn(this.bin, prepared.args, {
        cwd: n.cwd,
        env: bwrapEnvironment(env, prepared.nodeBinDir, { allowActorEnv: n.kind === 'runner' }),
        stdio: stdio ?? ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (error) {
      runCleanupStepsSync([
        () => bridges.closeSync(),
        () => { if (prepared) removeCreatedEmptyFiles(prepared.createdFiles); },
      ]);
      throw error;
    }
    const createdFiles = prepared.createdFiles;
    trackSandboxChild(child, {
      stop: (signal) => { if (signal === 'SIGKILL') bridges.closeSync(); },
      afterClose: () => runCleanupSteps([
        () => bridges.close(),
        () => removeCreatedEmptyFiles(createdFiles),
      ]),
    });
    return child;
  }
  async selfTest(): Promise<void> {
    await runContractSuite(this);
  }
}

// ---------------------------------------------------------------------------
// Seatbelt

export class SeatbeltBackend implements SandboxBackend {
  readonly name = 'seatbelt' as const;
  isAvailable(): boolean {
    return isSandboxExecAvailable();
  }
  spawn(job: JailSpec, cmd: string, args: string[], env: NodeJS.ProcessEnv, stdio?: SandboxStdio): ChildProcess {
    const n = normalizeJob(job);
    assertSafeJobPaths(n);
    if (n.network === 'container-stack' || n.network === 'container-agent') {
      throw new Error(`the seatbelt backend has no "${n.network}" network; use the container backend`);
    }
    const allowLoopback = n.network === 'loopback';
    ensureDirectory(n.jobTmpDir);
    const profile = n.kind === 'agent'
      ? buildOpenCodeSandboxProfile({
          workspaceDir: n.workspaceDir,
          controlDir: n.controlDir ?? path.join(n.jobTmpDir, 'sealed-control'),
          jobTmpDir: n.jobTmpDir,
          opencodeHomeDir: n.opencodeHomeDir ?? path.join(n.jobTmpDir, 'opencode-home'),
          allowNodeModulesAndPlaywright: n.allowNodeModulesAndPlaywright,
          extraReadSubpaths: n.extraReads,
          workspaceReadSubpaths: n.narrowedReads ? n.reads : undefined,
          workspaceReadLiterals: n.narrowedReads ? n.readFiles : undefined,
          workspaceWriteSubpaths: n.narrowedWrites ? n.writes : undefined,
          workspaceWriteLiterals: n.narrowedWrites ? n.writeFiles : undefined,
          // Exact ports only on request: OpenCode's own client reaches its
          // in-process server on an ephemeral loopback port.
          allowedLoopbackPorts: job.exactLoopbackPorts ? n.loopbackPorts : undefined,
          allowLoopback,
        })
      : buildRunnerSandboxProfile({
          workspaceDir: n.workspaceDir,
          jobTmpDir: n.jobTmpDir,
          repoRoot: n.repoRoot,
          controlDir: n.controlDir,
          extraReadSubpaths: [
            ...n.reads,
            ...n.readFiles,
            ...n.extraReads,
            ...(n.allowNodeModulesAndPlaywright ? [path.join(n.repoRoot, 'node_modules'), ...playwrightCachePaths()] : []),
          ],
          writeSubpaths: [...n.writes, ...n.writeFiles],
          readOnlyWorkspace: job.readOnlyWorkspace,
          denyWriteLiterals: n.denied,
          allowLoopback,
        });
    // The profile is read once by sandbox-exec; a later change has no effect.
    const profileDir = fs.mkdtempSync(path.join(n.jobTmpDir, 'sandbox-profile-'));
    const profilePath = path.join(profileDir, 'profile.sb');
    fs.writeFileSync(profilePath, profile);
    let child: ChildProcess;
    try {
      child = spawn(SANDBOX_EXEC_BIN, ['-f', profilePath, cmd, ...args], {
        cwd: n.cwd,
        env: jailEnvironment(env, { allowActorEnv: n.kind === 'runner' }),
        stdio: stdio ?? ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (error) {
      fs.rmSync(profileDir, { recursive: true, force: true });
      throw error;
    }
    trackSandboxChild(child, {
      afterClose: () => fs.rmSync(profileDir, { recursive: true, force: true }),
    });
    return child;
  }
  async selfTest(): Promise<void> {
    await runContractSuite(this);
  }
}

// ---------------------------------------------------------------------------
// Container

export type ContainerRuntime = 'docker' | 'podman';
export type ContainerBackendOptions = {
  runtime?: ContainerRuntime;
  image?: string;
};

const CONTAINER_RUNTIMES: ContainerRuntime[] = ['docker', 'podman'];
const RESERVED_NETWORKS = new Set(['host', 'bridge', 'default', 'none', 'podman', 'slirp4netns', 'pasta']);

function probeContainerRuntime(runtime: ContainerRuntime): { rootless: boolean } | null {
  try {
    const format = runtime === 'podman' ? '{{.Host.Security.Rootless}}' : '{{json .SecurityOptions}}';
    const info = execFileSync(runtime, ['info', '--format', format], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
    });
    return { rootless: runtime === 'podman' ? info.trim() === 'true' : /rootless/.test(info) };
  } catch {
    return null;
  }
}

function assertMountSpecPath(value: string): void {
  if (/[,"\n\r\0]/.test(value)) throw new Error(`refusing a container mount path with a comma, quote or line break: ${value}`);
}

export type ContainerArgsOptions = {
  image?: string;
  containerName?: string;
  envFile?: string;
  /** --user / --userns flags that map the container user onto the host user. */
  userArgs?: string[];
  bridges?: LoopbackBridge[];
  /** Keep stdin attached for an interactive stdio tool worker (`docker run -i`). */
  interactive?: boolean;
};

function prepareContainer(
  job: JailSpec,
  cmd: string,
  args: string[],
  opts: ContainerArgsOptions,
): { args: string[]; createdFiles: string[] } {
  const n = normalizeJob(job);
  assertSafeJobPaths(n);
  const network = containerNetworkFor(n, job);
  const bridges = opts.bridges ?? [];
  const image = opts.image ?? process.env.QA_SANDBOX_IMAGE ?? 'node:24-slim';
  const name = opts.containerName ?? `qa-sandbox-${process.pid}-${Date.now()}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new Error(`invalid container name "${name}"`);
  // Planned before any folder or file is created for the job.
  const command = planContainerCommand(cmd, { hostNode: isHostNode(cmd) });
  const { mounts, createdFiles } = planJobMounts(n, mountPolicy(n), [
    ...command.mounts.map(({ host, guests }): MountEntry => ({ host, guests, rank: 0 })),
    ...bridgeSocketEntries(bridges),
  ]);
  const out = [
    'run', '--rm', '--init', '--name', name,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    // Chromium alone runs a few hundred threads; the limit stops fork bombs.
    '--pids-limit=1024',
    '--memory=2g',
    // No writable /tmp: the job's TMPDIR is its own temp folder, and a tmpfs
    // there would make the folders above a /tmp mount (a narrowed agent's
    // workspace) writable.
    `--network=${network}`,
    ...(opts.userArgs ?? []),
  ];
  for (const mount of mounts) {
    assertMountSpecPath(mount.host);
    assertMountSpecPath(mount.guest);
    out.push('--mount', `type=bind,source=${mount.host},target=${mount.guest}${mount.mode === 'ro' ? ',readonly' : ''}`);
  }
  if (opts.interactive) out.push('-i');
  if (opts.envFile) out.push('--env-file', opts.envFile);
  out.push('--workdir', n.cwd, image, ...jailCommand(command.command, args, bridges, 'node'));
  return { args: out, createdFiles };
}

/** `none`, or the named network of a container-* mode (format and name checked). */
function containerNetworkFor(n: NormalizedJob, job: JailSpec): string {
  if (n.network === 'container-stack' || n.network === 'container-agent') {
    const name = job.containerNetwork;
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) || RESERVED_NETWORKS.has(name)) {
      throw new Error(`network mode "${n.network}" needs a dedicated internal network, got "${name ?? ''}"`);
    }
    return name;
  }
  if (job.containerNetwork) {
    throw new Error(`containerNetwork is only for the container-* network modes, not "${n.network}"`);
  }
  return 'none';
}

/**
 * Refuses a named network that is not marked internal (no route out). Read
 * live at every spawn, never cached by name: a network removed and created
 * again under the same name without --internal must not pass. Docker reports
 * `Internal`, Podman `internal`; an inspect that fails refuses too.
 */
export function assertInternalContainerNetwork(runtime: ContainerRuntime, name: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(execFileSync(runtime, ['network', 'inspect', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }));
  } catch (error) {
    const detail = String((error as { stderr?: string }).stderr ?? '').trim() || (error as Error).message;
    throw new Error(`cannot inspect container network "${name}", refusing to run on it: ${detail}`);
  }
  const first = (Array.isArray(parsed) ? parsed[0] : parsed) as { Internal?: unknown; internal?: unknown } | undefined;
  const flag = first?.Internal ?? first?.internal;
  if (flag !== true) {
    throw new Error(`container network "${name}" is not an internal network (no route out), refusing to run on it`);
  }
}

/** Container argv for a job. Environment values never appear in argv (see --env-file). */
export function buildContainerArgs(job: JailSpec, cmd: string, args: string[], opts: ContainerArgsOptions = {}): string[] {
  const prepared = prepareContainer(job, cmd, args, opts);
  removeCreatedEmptyFiles(prepared.createdFiles);
  return prepared.args;
}

let containerCounter = 0;

function removeContainerSync(runtime: ContainerRuntime, name: string): void {
  try {
    execFileSync(runtime, ['rm', '-f', name], { stdio: 'ignore', timeout: 15_000 });
  } catch { /* already removed, or the runtime is gone */ }
}

function runtimeCall(runtime: ContainerRuntime, args: string[]): Promise<void> {
  return new Promise((resolve) => {
    execFile(runtime, args, { timeout: 15_000 }, () => resolve());
  });
}

export class ContainerBackend implements SandboxBackend {
  readonly name = 'container' as const;
  readonly image: string;
  private readonly preferred?: ContainerRuntime;
  private probed = false;
  private detected?: ContainerRuntime;
  private rootless = false;
  constructor(opts: ContainerBackendOptions = {}) {
    this.preferred = opts.runtime;
    this.image = opts.image ?? process.env.QA_SANDBOX_IMAGE ?? 'node:24-slim';
  }
  private probe(): void {
    if (this.probed) return;
    this.probed = true;
    const fromEnv = CONTAINER_RUNTIMES.find((runtime) => runtime === process.env.QA_CONTAINER_RUNTIME);
    const candidates = this.preferred ? [this.preferred] : unique([...(fromEnv ? [fromEnv] : []), ...CONTAINER_RUNTIMES]);
    for (const runtime of candidates) {
      const info = probeContainerRuntime(runtime);
      if (info) {
        this.detected = runtime;
        this.rootless = info.rootless;
        return;
      }
    }
  }
  get runtime(): ContainerRuntime | undefined {
    this.probe();
    return this.detected;
  }
  get containerRuntime(): ContainerRuntime | undefined {
    return this.runtime;
  }
  /** UNIX sockets do not cross Colima's or Docker Desktop's file sharing. */
  get supportsLoopbackBridge(): boolean {
    return process.platform === 'linux';
  }
  isAvailable(): boolean {
    return this.runtime !== undefined;
  }
  /**
   * Maps the container user onto the host user so bind mounts keep host
   * permissions: rootful Docker runs as the host uid:gid, Podman keeps the id,
   * rootless Docker's root already is the host user.
   */
  userArgs(): string[] {
    const runtime = this.runtime;
    if (runtime === 'podman') return ['--userns=keep-id'];
    if (runtime === 'docker' && !this.rootless && typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      return ['--user', `${process.getuid()}:${process.getgid()}`];
    }
    return [];
  }
  spawn(job: JailSpec, cmd: string, args: string[], env: NodeJS.ProcessEnv, stdio?: SandboxStdio): ChildProcess {
    const runtime = this.runtime;
    if (!runtime) throw new Error('no usable Docker or Podman runtime is available');
    const n = normalizeJob(job);
    if (n.network === 'loopback' && n.loopbackPorts.length > 0 && !this.supportsLoopbackBridge) {
      throw new Error('the container backend bridges host loopback ports only on a Linux host; use Seatbelt on macOS');
    }
    const network = containerNetworkFor(n, job);
    if (network !== 'none') assertInternalContainerNetwork(runtime, network);
    ensureDirectory(n.jobTmpDir);
    const name = `qa-sandbox-${process.pid}-${++containerCounter}-${crypto.randomBytes(3).toString('hex')}`;
    // Values go through a private env file, never argv (visible in `ps`).
    const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sandbox-env-'));
    const envFile = path.join(envDir, 'env');
    let bridges: OpenBridges | undefined;
    let prepared: { args: string[]; createdFiles: string[] } | undefined;
    let child: ChildProcess;
    try {
      fs.writeFileSync(envFile, containerEnvFileText(env, { allowActorEnv: n.kind === 'runner' }), { mode: 0o600 });
      bridges = openLoopbackBridges(n);
      prepared = prepareContainer(job, cmd, args, {
        image: this.image,
        containerName: name,
        envFile,
        userArgs: this.userArgs(),
        bridges: bridges.bridges,
        interactive: stdio?.[0] === 'pipe',
      });
      child = spawn(runtime, prepared.args, {
        cwd: n.cwd,
        // These variables configure the host-side CLI (DOCKER_HOST, contexts).
        // The container receives only the env file.
        env: process.env,
        stdio: stdio ?? ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (error) {
      runCleanupStepsSync([
        () => bridges?.closeSync(),
        () => { if (prepared) removeCreatedEmptyFiles(prepared.createdFiles); },
        () => removeTree(envDir),
      ]);
      throw error;
    }
    const openBridges = bridges;
    const createdFiles = prepared.createdFiles;
    trackSandboxChild(child, {
      stop: (signal) => {
        if (signal === 'SIGKILL') {
          runCleanupStepsSync([
            () => removeContainerSync(runtime, name),
            () => openBridges.closeSync(),
            () => removeTree(envDir),
          ]);
        } else {
          // The CLI may exit on SIGTERM without forwarding it.
          void runtimeCall(runtime, ['kill', `--signal=${signal}`, name]);
        }
      },
      // Each step runs even when an earlier one fails, so a failure never
      // leaves the container, the bridges or the env file behind.
      afterClose: () => runCleanupSteps([
        // Always: a CLI that exited (timeout, signal, crash) can leave the
        // container running; `rm -f` of a removed container is a no-op.
        () => runtimeCall(runtime, ['rm', '-f', name]),
        () => openBridges.close(),
        () => removeCreatedEmptyFiles(createdFiles),
        () => fs.rmSync(envDir, { recursive: true, force: true }),
      ]),
    });
    return child;
  }
  async selfTest(): Promise<void> {
    await runContractSuite(this);
  }
}

const BACKEND_NAMES: SandboxBackendName[] = ['seatbelt', 'bwrap', 'container'];
const selectedBackends = new Map<string, SandboxBackend>();

/**
 * The backend for this host, chosen once per process: an explicit name or
 * QA_SANDBOX_BACKEND, else Seatbelt on macOS, else a container runtime, else
 * bwrap. Throws rather than run anything unjailed.
 */
export function selectSandboxBackend(preferred?: SandboxBackendName): SandboxBackend {
  const requested = preferred ?? (process.env.QA_SANDBOX_BACKEND || undefined);
  if (requested !== undefined && !BACKEND_NAMES.includes(requested as SandboxBackendName)) {
    throw new Error(`unknown sandbox backend "${requested}"; refusing unsandboxed execution`);
  }
  const key = requested ?? 'auto';
  const cached = selectedBackends.get(key);
  if (cached) return cached;
  let backend: SandboxBackend;
  if (requested === 'seatbelt') backend = new SeatbeltBackend();
  else if (requested === 'bwrap') backend = new BwrapBackend();
  else if (requested === 'container') backend = new ContainerBackend();
  else if (process.platform === 'darwin') backend = new SeatbeltBackend();
  else {
    const container = new ContainerBackend();
    backend = container.isAvailable() ? container : new BwrapBackend();
  }
  if (!backend.isAvailable()) {
    const reason = backend instanceof BwrapBackend && backend.unavailableReason ? ` (${backend.unavailableReason})` : '';
    throw new Error(`sandbox backend "${backend.name}" is unavailable${reason}; refusing unsandboxed execution`);
  }
  selectedBackends.set(key, backend);
  return backend;
}

// ---------------------------------------------------------------------------
// Host side of the UNIX-socket bridge

export type ProxyBridge = {
  server: net.Server;
  ready: Promise<void>;
  close: () => Promise<void>;
  closeSync: () => void;
};

export function createProxyUnixBridge(targetHost: string, targetPort: number, socketPath: string): ProxyBridge {
  try { fs.unlinkSync(socketPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const sockets = new Set<net.Socket>();
  // Half-open on both sides, torn down together only on an error: see the
  // loopback bridge notes above LOOPBACK_LAUNCHER.
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const target = net.connect({ port: targetPort, host: targetHost, allowHalfOpen: true });
    sockets.add(client);
    sockets.add(target);
    const destroyBoth = (): void => {
      client.destroy();
      target.destroy();
    };
    client.on('error', destroyBoth);
    target.on('error', destroyBoth);
    client.on('close', (hadError) => {
      sockets.delete(client);
      if (hadError) destroyBoth();
    });
    target.on('close', (hadError) => {
      sockets.delete(target);
      if (hadError) destroyBoth();
    });
    client.pipe(target);
    target.pipe(client);
  });
  // Errors after listen (rare) must not crash the host process.
  server.on('error', () => {});
  const ready = new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // UNIX-socket binds happen synchronously inside listen(): the socket file
    // exists before spawn() starts the jailed launcher.
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  ready.catch(() => { /* surfaced to callers that await ready */ });
  // close() and closeSync() never throw: they run from teardown paths. The
  // socket may already be gone (the server's close unlinks it) or its folder
  // may have been removed (ENOENT, ENOTDIR, ELOOP); anything else is left for
  // the folder's own removal.
  const unlinkSocket = (): void => {
    try { fs.unlinkSync(socketPath); } catch { /* best effort */ }
  };
  // Destroying every relayed socket and closing the listener happen in the
  // same tick, so no new connection slips in between, and an upstream that
  // never closes cannot hold close() open.
  const stop = (): Promise<void> => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (!server.listening) return Promise.resolve();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    server,
    ready,
    close: async () => {
      try {
        await stop();
      } finally {
        unlinkSocket();
      }
    },
    closeSync: () => {
      void stop();
      unlinkSocket();
    },
  };
}

// ---------------------------------------------------------------------------
// Two-network layout (D2): `stack-net` holds the stack and the spec runner,
// `agent-net` the agent and the egress proxy. Both are --internal (no route
// out); only a proxy container attached to a second network reaches out.

export type TwoNetworks = { stackNetwork: string; agentNetwork: string };

export function ensureTwoNetworks(runtime: ContainerRuntime, prefix = `qa-sandbox-${process.pid}`): TwoNetworks {
  const base = `${prefix.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 40)}-${crypto.randomBytes(3).toString('hex')}`;
  const networks: TwoNetworks = { stackNetwork: `${base}-stack-net`, agentNetwork: `${base}-agent-net` };
  const created: string[] = [];
  try {
    for (const name of [networks.stackNetwork, networks.agentNetwork]) {
      execFileSync(runtime, ['network', 'create', '--internal', '--label', 'qa-sandbox=1', name], { stdio: 'ignore', timeout: 15_000 });
      created.push(name);
    }
  } catch (error) {
    for (const name of created) {
      try { execFileSync(runtime, ['network', 'rm', name], { stdio: 'ignore', timeout: 15_000 }); } catch { /* best effort */ }
    }
    throw error;
  }
  return networks;
}

export function cleanupTwoNetworks(runtime: ContainerRuntime, networks: TwoNetworks): void {
  for (const name of [networks.agentNetwork, networks.stackNetwork]) {
    try { execFileSync(runtime, ['network', 'rm', name], { stdio: 'ignore', timeout: 15_000 }); } catch { /* already removed */ }
  }
}
