// Shared module for the control plane: the five environment variables, YAML loading,
// the state file (active scenario + simulated clock) and small date/duration helpers.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const fromRoot = (p: string) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

// The environment variables every control-plane tool reads (defaults from the phase README).
export const stateDir = () => fromRoot(process.env.MOCK_STATE_DIR ?? '.mock-state');
export const toolsDir = () => fromRoot(process.env.MOCK_TOOLS_DIR ?? 'mock-tools');
export const scenariosDir = () => fromRoot(process.env.SCENARIOS_DIR ?? 'scenarios');
// The owner's own scenarios, outside the repository (git-ignored). A custom
// scenario has no answer key; it is the world the agents are given, never scored.
export const scenariosLocalDir = () => fromRoot(process.env.SCENARIOS_LOCAL_DIR ?? 'scenarios-local');
export const bugsRegistryFile = () => fromRoot(process.env.BUGS_REGISTRY ?? 'bugs/registry.yaml');
export const servicePort = (def: number) => (process.env.PORT ? Number(process.env.PORT) : def);

/**
 * Whether anything holds a loopback port, found without an HTTP request. Both
 * ways are needed: macOS lets a second server bind 127.0.0.1 beside one that
 * listens on every address, and a server that does not accept yet shows only
 * when the port is bound.
 */
export async function portInUse(port: number): Promise<boolean> {
  const answers = await new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (used: boolean): void => {
      socket.destroy();
      resolve(used);
    };
    socket.setTimeout(2000, () => done(true));
    socket.once('connect', () => done(socket.localPort !== port)); // a connection to a free port can end in itself
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code !== 'ECONNREFUSED'));
  });
  if (answers) return true;
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(true));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(false)));
  });
}

export function loadYaml<T>(file: string): T {
  return YAML.parse(fs.readFileSync(file, 'utf8')) as T;
}

// --- the state file: { "scenario": string | null, "clock": string | null } ---

export type State = { scenario: string | null; clock: string | null };
const stateFile = () => path.join(stateDir(), 'state.json');

export function readState(): State {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as Partial<State>;
    return { scenario: raw.scenario ?? null, clock: raw.clock ?? null };
  } catch {
    return { scenario: null, clock: null }; // missing file or folder: both null
  }
}

export function writeState(s: State): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2) + '\n');
}

// "Now" for every tool: the simulated clock if one is set, otherwise the real time.
export function now(): Date {
  const s = readState();
  return s.clock ? new Date(s.clock) : new Date();
}

// "90m", "3h", "1d" -> milliseconds. Anything else is an error.
export function parseDuration(s: string): number {
  const m = /^(\d+)(m|h|d)$/.exec(String(s ?? '').trim());
  if (!m) throw new Error(`invalid duration: ${s}`);
  const n = Number(m[1]);
  return n * (m[2] === 'm' ? 60_000 : m[2] === 'h' ? 3_600_000 : 86_400_000);
}

// A valid ISO date string, or nothing.
export const isDate = (s: unknown): s is string => typeof s === 'string' && !Number.isNaN(Date.parse(s));
