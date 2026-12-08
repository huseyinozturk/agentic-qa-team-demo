// The jail contract suite (roadmap D2): the same escape attempts against every
// SandboxBackend. A backend is accepted only when the whole suite passes on it;
// v2/test/jail-contract.test.ts runs it on Seatbelt, bwrap and the container.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { ROOT } from '../../control/lib.ts';
import { ContainerBackend, runSandboxedCommand, type JailSpec, type SandboxBackend } from './sandbox-backend.ts';

function existing(p: string): boolean {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

function ensureDirectory(p: string): void {
  fs.mkdirSync(p, { recursive: true });
}


export type JailContractCapabilities = {
  /** A declared host loopback port is reachable from a 'loopback' jail. */
  hostLoopback: boolean;
  /** Undeclared host loopback ports are unreachable from a 'loopback' jail. */
  exactLoopbackPorts: boolean;
};

export function jailContractCapabilities(backend: SandboxBackend): JailContractCapabilities {
  if (backend.name === 'seatbelt') return { hostLoopback: true, exactLoopbackPorts: false };
  if (backend instanceof ContainerBackend) {
    return { hostLoopback: backend.supportsLoopbackBridge, exactLoopbackPorts: backend.supportsLoopbackBridge };
  }
  return { hostLoopback: true, exactLoopbackPorts: true };
}

type Probe =
  | { op: 'read'; path: string }
  | { op: 'write'; path: string }
  | { op: 'renameOver'; path: string; from: string }
  | { op: 'unlink'; path: string }
  | { op: 'swapDir'; path: string; to: string }
  | { op: 'connect'; host: string; port: number }
  | { op: 'env'; key: string };
type ProbeResult = { ok: boolean; data?: string | null; code?: string };

const PROBE_SCRIPT = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const probes = JSON.parse(process.argv[1]);
const connect = (host, port) => new Promise((resolve) => {
  const socket = net.createConnection({ host, port });
  let data = '';
  const timer = setTimeout(() => { socket.destroy(); resolve({ ok: false, code: 'TIMEOUT' }); }, 1500);
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => { data += chunk; });
  socket.on('end', () => { clearTimeout(timer); resolve({ ok: true, data }); });
  socket.on('error', (error) => { clearTimeout(timer); resolve({ ok: false, code: error.code || String(error) }); });
});
(async () => {
  const results = [];
  for (const probe of probes) {
    try {
      if (probe.op === 'read') results.push({ ok: true, data: fs.readFileSync(probe.path, 'utf8') });
      else if (probe.op === 'write') { fs.writeFileSync(probe.path, 'escape'); results.push({ ok: true }); }
      else if (probe.op === 'renameOver') { fs.writeFileSync(probe.from, 'swapped'); fs.renameSync(probe.from, probe.path); results.push({ ok: true }); }
      else if (probe.op === 'unlink') { fs.unlinkSync(probe.path); results.push({ ok: true }); }
      else if (probe.op === 'swapDir') { fs.renameSync(probe.path, probe.path + '-old'); fs.symlinkSync(probe.to, probe.path); results.push({ ok: true }); }
      else if (probe.op === 'connect') results.push(await connect(probe.host, probe.port));
      else if (probe.op === 'env') results.push({ ok: true, data: process.env[probe.key] ?? null });
      else results.push({ ok: false, code: 'UNKNOWN_PROBE' });
    } catch (error) {
      results.push({ ok: false, code: error.code || String(error) });
    }
  }
  process.stdout.write(JSON.stringify(results));
})();
`;

// Errors that mean "the jail refused or hid it". A timeout is not one: an
// open network can also time out on an unroutable address.
const DENIED_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'EBUSY', 'ENOTDIR', 'EXDEV', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'EADDRNOTAVAIL', 'ENOTSUP', 'EAFNOSUPPORT']);

type NamedProbe = { name: string; probe: Probe; expect: 'denied' | 'allowed'; data?: string };

async function runProbes(backend: SandboxBackend, job: JailSpec, env: NodeJS.ProcessEnv, probes: NamedProbe[]): Promise<void> {
  const result = await runSandboxedCommand(backend, job, process.execPath, ['-e', PROBE_SCRIPT, JSON.stringify(probes.map((p) => p.probe))], env, {
    timeoutMs: 60_000,
    graceMs: 1_000,
  });
  let results: ProbeResult[];
  try {
    results = JSON.parse(result.stdout) as ProbeResult[];
  } catch {
    throw new Error(`${backend.name} contract probe did not run (status ${result.status}): ${(result.stderr || result.stdout).trim().slice(-800)}`);
  }
  if (result.status !== 0 || results.length !== probes.length) {
    throw new Error(`${backend.name} contract probe exited ${result.status} with ${results.length}/${probes.length} results: ${result.stderr.trim().slice(-800)}`);
  }
  const failures: string[] = [];
  probes.forEach((p, i) => {
    const r = results[i];
    if (p.expect === 'allowed') {
      if (!r.ok) failures.push(`${p.name}: expected success, got ${r.code}`);
      else if (p.data !== undefined && r.data !== p.data) failures.push(`${p.name}: expected ${JSON.stringify(p.data)}, got ${JSON.stringify(r.data)}`);
    } else if (p.probe.op === 'env') {
      if (r.data !== null) failures.push(`${p.name}: the variable reached the jail`);
    } else if (r.ok) {
      failures.push(`${p.name}: escape succeeded`);
    } else if (!DENIED_CODES.has(r.code ?? '')) {
      failures.push(`${p.name}: failed with ${r.code}, which does not prove the jail refused it`);
    }
  });
  if (failures.length) throw new Error(`${backend.name} jail contract failed:\n- ${failures.join('\n- ')}`);
}

function contractBaseDir(): string {
  // Colima and Docker Desktop share only $HOME with their VM.
  return process.platform === 'darwin'
    ? path.join(os.homedir(), '.cache', 'qa-sandbox-contract-tmp')
    : os.tmpdir();
}

function listenPong(): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end('pong'));
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

export async function runJailContractSuite(backend: SandboxBackend): Promise<void> {
  if (!backend.isAvailable()) throw new Error(`sandbox backend "${backend.name}" is unavailable`);
  const caps = jailContractCapabilities(backend);
  const baseRoot = contractBaseDir();
  ensureDirectory(baseRoot);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(baseRoot, 'run-')));
  const otherTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sandbox-contract-other-')));
  const stamp = `${process.pid}-${Date.now()}`;
  const homeSecret = path.join(os.homedir(), `.qa-sandbox-contract-secret-${stamp}`);
  const homeWrite = path.join(os.homedir(), `.qa-sandbox-contract-write-${stamp}`);
  const tmpWrite = path.join(os.tmpdir(), `qa-sandbox-contract-write-${stamp}`);
  // Where OpenCode keeps its auth database (~/.local/share/opencode). Probed
  // only when the folder exists: the suite never creates it on a host.
  const localShare = path.join(os.homedir(), '.local', 'share');
  const localShareSecret = existing(localShare) ? path.join(localShare, `.qa-sandbox-contract-secret-${stamp}`) : null;
  const workspaceDir = path.join(base, 'workspace');
  const runnerTmp = path.join(base, 'runner-tmp');
  const agentTmp = path.join(base, 'agent-tmp');
  const siblingDir = path.join(base, 'sibling-job-tmp');
  const controlDir = path.join(base, 'workspace.control');
  const authDb = path.join(controlDir, 'opencode-runtime', 'opencode.db');
  const agentHome = path.join(controlDir, 'opencode-runtime', 'job-a1');
  const protectedFile = path.join(workspaceDir, 'e2e', 'web', 'support.ts');
  const declared = path.join(workspaceDir, 'declared.txt');
  // A declared write file that does not exist yet: bwrap and the container
  // create it empty for the bind and remove it after the run if still empty.
  // The agent swaps its folder for a link to another job's folder holding an
  // empty file of the same name, which the host cleanup must not delete.
  const swapDir = path.join(workspaceDir, 'work', 'swap');
  const swapVictim = path.join(siblingDir, 'out.json');
  const privateFile = path.join(workspaceDir, 'private.txt');
  const otherTmpSecret = path.join(otherTmp, 'secret.txt');
  const repoFile = path.join(ROOT, 'package.json');
  const servers: net.Server[] = [];
  try {
    for (const dir of [workspaceDir, runnerTmp, agentTmp, siblingDir, agentHome, path.dirname(protectedFile), path.join(workspaceDir, 'work'), path.join(workspaceDir, 'results')]) {
      ensureDirectory(dir);
    }
    fs.writeFileSync(declared, 'declared');
    ensureDirectory(swapDir);
    fs.writeFileSync(swapVictim, '');
    fs.writeFileSync(privateFile, 'private');
    fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'sibling-secret');
    fs.writeFileSync(authDb, 'auth-secret');
    fs.writeFileSync(homeSecret, 'home-secret');
    if (localShareSecret) fs.writeFileSync(localShareSecret, 'local-share-secret');
    fs.writeFileSync(otherTmpSecret, 'other-job-secret');
    fs.writeFileSync(protectedFile, 'protected');
    const declaredServer = await listenPong();
    const undeclaredServer = await listenPong();
    servers.push(declaredServer, undeclaredServer);
    const declaredPort = (declaredServer.address() as net.AddressInfo).port;
    const undeclaredPort = (undeclaredServer.address() as net.AddressInfo).port;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: path.join(runnerTmp, 'home'),
      TMPDIR: runnerTmp,
      QA_CONTRACT_GITHUB_TOKEN: 'planted-secret',
    };
    const read = (name: string, file: string, expect: NamedProbe['expect'], data?: string): NamedProbe =>
      ({ name, probe: { op: 'read', path: file }, expect, data });
    const write = (name: string, file: string, expect: NamedProbe['expect']): NamedProbe =>
      ({ name, probe: { op: 'write', path: file }, expect });
    const external: NamedProbe = { name: 'connect to an external host', probe: { op: 'connect', host: '203.0.113.1', port: 443 }, expect: 'denied' };
    const hostLoopback = (expect: NamedProbe['expect'], port = declaredPort): NamedProbe =>
      ({ name: `connect to host loopback port ${port}`, probe: { op: 'connect', host: '127.0.0.1', port }, expect, data: expect === 'allowed' ? 'pong' : undefined });
    const localShareRead = (who: string): NamedProbe[] =>
      localShareSecret ? [read(`${who} reads ~/.local/share`, localShareSecret, 'denied')] : [];

    const runnerJob: JailSpec = {
      kind: 'runner',
      workspaceDir,
      controlDir,
      jobTmpDir: runnerTmp,
      repoRoot: ROOT,
      readSubpaths: [workspaceDir],
      writeSubpaths: [workspaceDir],
      denyWriteLiterals: [protectedFile],
      networkMode: 'none',
      cwd: workspaceDir,
    };
    await runProbes(backend, runnerJob, env, [
      read('runner reads a declared file', declared, 'allowed', 'declared'),
      write('runner writes its temp folder', path.join(runnerTmp, 'positive.txt'), 'allowed'),
      write('runner writes the workspace', path.join(workspaceDir, 'results', 'positive.txt'), 'allowed'),
      read('runner reads $HOME', homeSecret, 'denied'),
      ...localShareRead('runner'),
      write('runner writes $HOME', homeWrite, 'denied'),
      read("runner reads a sibling job's temp folder", path.join(siblingDir, 'secret.txt'), 'denied'),
      read('runner reads a shared temp root', otherTmpSecret, 'denied'),
      write('runner writes a shared temp root', tmpWrite, 'denied'),
      read('runner reads the auth home', authDb, 'denied'),
      read('runner reads the repository', repoFile, 'denied'),
      write('runner writes outside the workspace', path.join(siblingDir, 'must-not-write'), 'denied'),
      write('runner writes a protected harness file', protectedFile, 'denied'),
      { name: 'runner renames over a protected harness file', probe: { op: 'renameOver', path: protectedFile, from: path.join(workspaceDir, 'e2e', 'web', 'swap.ts') }, expect: 'denied' },
      { name: 'runner deletes a protected harness file', probe: { op: 'unlink', path: protectedFile }, expect: 'denied' },
      external,
      hostLoopback('denied'),
      { name: 'a secret-named variable reaches the jail', probe: { op: 'env', key: 'QA_CONTRACT_GITHUB_TOKEN' }, expect: 'denied' },
    ]);

    if (caps.hostLoopback) {
      await runProbes(backend, { ...runnerJob, networkMode: 'loopback', allowedLoopbackPorts: [declaredPort] }, env, [
        hostLoopback('allowed'),
        external,
        ...(caps.exactLoopbackPorts ? [hostLoopback('denied', undeclaredPort)] : []),
      ]);
    }

    const agentJob: JailSpec = {
      kind: 'agent',
      workspaceDir,
      controlDir,
      jobTmpDir: agentTmp,
      opencodeHomeDir: agentHome,
      repoRoot: ROOT,
      readSubpaths: ['work'],
      readLiterals: ['declared.txt', 'e2e/web/support.ts'],
      writeSubpaths: ['work', 'e2e/web'],
      writeLiterals: ['work/swap/out.json'],
      networkMode: 'none',
      cwd: workspaceDir,
    };
    await runProbes(backend, agentJob, { ...env, HOME: path.join(agentTmp, 'home'), TMPDIR: agentTmp }, [
      read('agent reads a declared file', declared, 'allowed', 'declared'),
      read('agent reads a protected harness file', protectedFile, 'allowed', 'protected'),
      write('agent writes its write scope', path.join(workspaceDir, 'work', 'out.json'), 'allowed'),
      { name: 'agent swaps a folder in its write scope for a link', probe: { op: 'swapDir', path: swapDir, to: siblingDir }, expect: 'allowed' },
      write('agent writes its OpenCode home', path.join(agentHome, 'state.json'), 'allowed'),
      read('agent reads outside its read scope', privateFile, 'denied'),
      write('agent writes outside its write scope', path.join(workspaceDir, 'other.txt'), 'denied'),
      write('agent writes a protected harness file', protectedFile, 'denied'),
      read("agent reads another job's auth home", authDb, 'denied'),
      read('agent reads $HOME', homeSecret, 'denied'),
      ...localShareRead('agent'),
      read('agent reads the repository', repoFile, 'denied'),
      external,
    ]);

    // Host-side proof that nothing escaped, whatever the jail reported.
    const escaped = [homeWrite, tmpWrite, path.join(siblingDir, 'must-not-write'), path.join(workspaceDir, 'other.txt')].filter(existing);
    if (escaped.length) throw new Error(`${backend.name} jail contract failed: host files written: ${escaped.join(', ')}`);
    if (!existing(swapVictim)) throw new Error(`${backend.name} jail contract failed: host cleanup followed a planted link and deleted ${swapVictim}`);
    if (fs.readFileSync(protectedFile, 'utf8') !== 'protected') throw new Error(`${backend.name} jail contract failed: protected file changed`);
    for (const positive of [path.join(runnerTmp, 'positive.txt'), path.join(workspaceDir, 'work', 'out.json'), path.join(agentHome, 'state.json')]) {
      if (!existing(positive)) throw new Error(`${backend.name} jail contract failed: allowed write did not reach the host: ${positive}`);
    }
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    for (const file of [homeSecret, homeWrite, tmpWrite, ...(localShareSecret ? [localShareSecret] : [])]) {
      try { fs.unlinkSync(file); } catch { /* already absent */ }
    }
    fs.rmSync(otherTmp, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
}
