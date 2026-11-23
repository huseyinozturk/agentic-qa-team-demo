// be/flags.ts: the runtime flag table for the seeded bugs and failure modes.
// Every id in the bug registry is a flag, whatever its surface; the registry
// is the single list (read with the functions in control/registry.ts).
// In-memory (per process); at start-up (and after admin reset) the flags come
// from the active scenario in $MOCK_STATE_DIR/state.json.
import { readState, bugsRegistryFile } from '../control/lib.ts';
import { loadScenario } from '../control/scenario.ts';
import { loadRegistry } from '../control/registry.ts';
import { ApiError } from './db.ts';

// The flag ids are every id in the bug registry.
export function flagIds(registryFile = bugsRegistryFile()): string[] {
  return loadRegistry(registryFile).map((e) => e.id);
}

const values = new Map<string, boolean>();
let loaded = false;

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  for (const id of flagIds()) values.set(id, false);
}

export const isOn = (id: string): boolean => {
  ensureLoaded();
  return values.get(id) === true;
};

export const getAll = (): Record<string, boolean> => {
  ensureLoaded();
  return Object.fromEntries([...values.keys()].map((id) => [id, isOn(id)]));
};

// Turn flags on/off by id; an unknown id is refused and named.
export function setFlags(on: string[] = [], off: string[] = []): Record<string, boolean> {
  ensureLoaded();
  for (const id of [...on, ...off]) {
    if (!values.has(id)) throw new ApiError(400, 'unknown_flag', { id });
  }
  for (const id of on) values.set(id, true);
  for (const id of off) values.set(id, false);
  return getAll();
}

// All flags off, then the active scenario's backend.modes, backend.bugs, every
// surfaces.<key>.bugs list and every surfaces.<key>.changes list on (web, mobile,
// ios, android, whatever keys exist). Ids that are not flags are ignored.
export function loadFromScenario(): Record<string, boolean> {
  ensureLoaded();
  for (const id of values.keys()) values.set(id, false);
  const state = readState();
  if (state.scenario) {
    const { sc } = loadScenario(state.scenario);
    const ids = [
      ...(sc.backend?.modes ?? []),
      ...(sc.backend?.bugs ?? []),
      ...Object.values(sc.surfaces ?? {}).flatMap((s) => s?.bugs ?? []),
      ...Object.values(sc.surfaces ?? {}).flatMap((s) => s?.changes ?? []),
    ];
    for (const id of ids) if (values.has(id)) values.set(id, true);
  }
  return getAll();
}
