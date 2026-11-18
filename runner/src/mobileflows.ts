// Mobile flow loading: Maestro flows in E2E_MOBILE_DIR (default e2e/mobile),
// same header format as the old demo flows (parseFlow from lib.ts).
import path from 'node:path';
import { ROOT, loadConfig, walk, parseFlow, type Flow } from './lib.ts';

// E2E_MOBILE_DIR (default e2e/mobile) is the folder with the flows; relative values resolve from the repo root.
export const mobileDir = (): string => {
  const p = process.env.E2E_MOBILE_DIR ?? 'e2e/mobile';
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
};

// Flow files are cases; subflows are shared steps and are not counted.
export function loadMobileFlows(): Flow[] {
  const dir = mobileDir();
  const sub = `${path.sep}subflows${path.sep}`;
  return walk(dir)
    .filter((p) => p.endsWith('.yaml') && !p.includes(sub))
    .sort()
    .map((p) => parseFlow(p));
}

// Same suite rules as the other surfaces: tags from e2e/e2e.config.json.
export function suiteMobileFlows(suite: string): Flow[] {
  const cfg = loadConfig();
  const def = cfg.suites[suite];
  if (!def) throw new Error(`unknown suite "${suite}" (have: ${Object.keys(cfg.suites).join(', ')})`);
  return loadMobileFlows().filter((f) => f.tags.some((t) => def.tags.includes(t)));
}
