// Web spec loading: the four-line `//` header and suite selection for the web surface.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig, walk } from './lib.ts';

export type WebFlow = {
  file: string; // path relative to ROOT
  caseId: string;
  tickets: string[];
  name: string;
  tags: string[];
  framework: 'playwright';
};

// E2E_WEB_DIR (default e2e/web) is the folder with the specs; relative values resolve from the repo root.
export const webDir = (): string => {
  const p = process.env.E2E_WEB_DIR ?? 'e2e/web';
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
};

export type SpecHeader = { caseId: string; tickets: string[]; name: string; tags: string[] };

// The first four lines of a spec: // case:, // tickets: [..], // name:, // tags: [..].
export function parseSpecHeader(text: string): SpecHeader {
  const lines = text.split('\n').map((l) => l.trim());
  const field = (n: number, re: RegExp): string => re.exec(lines[n] ?? '')?.[1]?.trim() ?? '';
  const list = (raw: string): string[] =>
    raw
      .replace(/^\[/, '')
      .replace(/\]$/, '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    caseId: field(0, /^\/\/ case:\s*(.+)$/),
    tickets: list(field(1, /^\/\/ tickets:\s*(.+)$/)),
    name: field(2, /^\/\/ name:\s*(.+)$/),
    tags: list(field(3, /^\/\/ tags:\s*(.+)$/)),
  };
}

export function loadWebFlows(): WebFlow[] {
  const dir = webDir();
  return walk(dir)
    .filter((p) => p.endsWith('.spec.ts'))
    .sort()
    .map((p) => {
      const h = parseSpecHeader(fs.readFileSync(p, 'utf8'));
      return { file: path.relative(ROOT, p), ...h, framework: 'playwright' as const };
    });
}

// Same suite rules as Maestro: tags from e2e/e2e.config.json.
export function suiteWebFlows(suite: string): WebFlow[] {
  const cfg = loadConfig();
  const def = cfg.suites[suite];
  if (!def) throw new Error(`unknown suite "${suite}" (have: ${Object.keys(cfg.suites).join(', ')})`);
  return loadWebFlows().filter((f) => f.tags.some((t) => def.tags.includes(t)));
}
