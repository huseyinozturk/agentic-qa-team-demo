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
  flow?: string;
  dataKind?: string;
  needsCleanState?: boolean;
  needsCleanStateRaw?: string;
};

// E2E_WEB_DIR (default e2e/web) is the folder with the specs; relative values resolve from the repo root.
export const webDir = (): string => {
  const p = process.env.E2E_WEB_DIR ?? 'e2e/web';
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
};

export type SpecHeader = {
  caseId: string;
  tickets: string[];
  name: string;
  tags: string[];
  flow?: string;
  dataKind?: string;
  needsCleanState?: boolean;
  needsCleanStateRaw?: string;
};

// The first four lines of a spec: // case:, // tickets: [..], // name:, // tags: [..].
// Optional test data comments (// flow:, // data-kind:, // needs-clean-state:)
// may follow in the leading comment block.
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
  const optionalComment = (key: string): string => {
    const re = new RegExp(`^//\\s*${key}:\\s*(.*)$`);
    for (const line of lines.slice(4)) {
      if (!line.startsWith('//')) break;
      const match = re.exec(line);
      if (match) return match[1].trim();
    }
    return '';
  };
  const header: SpecHeader = {
    caseId: field(0, /^\/\/ case:\s*(.+)$/),
    tickets: list(field(1, /^\/\/ tickets:\s*(.+)$/)),
    name: field(2, /^\/\/ name:\s*(.+)$/),
    tags: list(field(3, /^\/\/ tags:\s*(.+)$/)),
  };
  const flow = optionalComment('flow');
  if (flow) header.flow = flow;
  const dataKind = optionalComment('data-kind');
  if (dataKind) header.dataKind = dataKind;
  const needsCleanState = optionalComment('needs-clean-state');
  if (needsCleanState) {
    header.needsCleanStateRaw = needsCleanState;
    if (needsCleanState === 'true') header.needsCleanState = true;
    else if (needsCleanState === 'false') header.needsCleanState = false;
  }
  return header;
}

function walkWebSpecs(dir: string): string[] {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(dir);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const out: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.mock-state' || entry.isSymbolicLink()) continue;
      const abs = path.join(current, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) visit(abs);
      else if (stat.isFile() && entry.name.endsWith('.spec.ts')) out.push(abs);
    }
  };
  visit(dir);
  return out.sort();
}

export function loadWebFlows(): WebFlow[] {
  const dir = webDir();
  return walkWebSpecs(dir).map((p) => {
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
