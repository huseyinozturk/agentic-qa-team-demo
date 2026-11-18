// be/flags.ts: the runtime flag table for the seeded bugs and failure modes.
// In-memory (per process); at start-up (and after admin reset) the flags come
// from the active scenario in $MOCK_STATE_DIR/state.json.
import { readState } from '../control/lib.ts';
import { loadScenario } from '../control/scenario.ts';
import { ApiError } from './db.ts';

// The 9 flag ids; all start false.
export const FLAG_IDS = [
  'BE-pagination-off-by-one',
  'BE-oversell-race',
  'BE-stale-price',
  'BE-campaign-expired-applied',
  'BE-campaign-stacks-twice',
  'BE-rounding-error',
  'BE-duplicate-webhook-double-credit',
  'MODE-slow-search',
  'MODE-error-category',
] as const;

const flags = new Map<string, boolean>(FLAG_IDS.map((id) => [id, false]));

export const isOn = (id: string) => flags.get(id) === true;
export const getAll = (): Record<string, boolean> =>
  Object.fromEntries(FLAG_IDS.map((id) => [id, isOn(id)]));

// Turn flags on/off by id; an unknown id is refused and named.
export function setFlags(on: string[] = [], off: string[] = []): Record<string, boolean> {
  for (const id of [...on, ...off]) {
    if (!flags.has(id)) throw new ApiError(400, 'unknown_flag', { id });
  }
  for (const id of on) flags.set(id, true);
  for (const id of off) flags.set(id, false);
  return getAll();
}

// All flags off, then the active scenario's backend.modes and backend.bugs on.
// Ids outside FLAG_IDS (other surfaces' bugs) are ignored here.
export function loadFromScenario(): Record<string, boolean> {
  for (const id of FLAG_IDS) flags.set(id, false);
  const state = readState();
  if (state.scenario) {
    const { sc } = loadScenario(state.scenario);
    const ids = [...(sc.backend?.modes ?? []), ...(sc.backend?.bugs ?? [])];
    for (const id of ids) if ((FLAG_IDS as readonly string[]).includes(id)) flags.set(id, true);
  }
  return getAll();
}
