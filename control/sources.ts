// control/sources.ts: the Analyst's sources - base design documents, docs, and
// the effective set of sources of a scenario (base + overlay). Overlays may
// deliberately conflict with other sources (that is phase 4B's point), so the
// effective set is only checked for shape, ids and files - never cross-checked.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, toolsDir, scenariosDir } from './lib.ts';
import { loadScenario, validateScenario, findScenario } from './scenario.ts';
import { loadRegistry } from './registry.ts';

const fromRoot = (p: string) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

// A testid is known when it appears in the web app (data-testid="...") or the
// mobile app (testID="..."), as a literal or as a template pattern
// (product-card-${id} counts as product-card-.+).
export function knownTestIds(): { exact: Set<string>; patterns: RegExp[] } {
  const files = [
    ...walk(path.join(ROOT, 'web/src')),
    ...walk(path.join(ROOT, 'mobile/src')),
    path.join(ROOT, 'mobile/App.tsx'),
  ].filter((f) => /\.tsx?$/.test(f) && fs.existsSync(f));
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:data-testid|testID)=(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
      const lit = m[1] ?? m[2];
      if (lit === undefined) continue;
      if (lit.includes('${')) patterns.push(new RegExp('^' + lit.replace(/[.*+?^()|[\]\\]/g, '\\$&').replace(/\$\{[^}]*\}/g, '.+') + '$'));
      else exact.add(lit);
    }
  }
  return { exact, patterns };
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

const known = (id: string, k: { exact: Set<string>; patterns: RegExp[] }) => k.exact.has(id) || k.patterns.some((p) => p.test(id));

// --- the design document format (phase 4A Task 1) ---

export type DesignDoc = {
  file: string; // path relative to the designs folder
  text: string;
  screenId: string;
  elements: string[];
  behaviourIds: string[];
  planted: string[];
};

// "Planted: missing-testids" as the first line after the title marks a design
// overlay that deliberately lists testids the app does not have.
export function parseDesign(file: string, text: string): DesignDoc {
  const lines = text.split('\n');
  const planted: string[] = [];
  // the first line after the title may carry Planted markers
  for (const l of lines.slice(1, 4)) {
    const m = /^Planted:\s*(.+)$/.exec(l.trim());
    if (m) planted.push(...m[1].split(',').map((s) => s.trim()).filter(Boolean));
    if (!l.startsWith('#') && l.trim() !== '' && !m) break;
  }
  const screenId = /^Screen id:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '';
  const elements = [...text.matchAll(/^- `([^`]+)`: .+$/gm)].map((m) => m[1]);
  const behaviourIds = [...text.matchAll(/^D(\d+) .+$/gm)].map((m) => `D${m[1]}`);
  return { file, text, screenId, elements, behaviourIds, planted };
}

// Shape + id checks for one design document. Problems name the file and value.
export function checkDesign(doc: DesignDoc, k: ReturnType<typeof knownTestIds>, requireShape: boolean): string[] {
  const problems: string[] = [];
  const at = (msg: string) => problems.push(`${doc.file}: ${msg}`);
  if (requireShape) {
    if (!/^# Design: .+$/m.test(doc.text)) at('missing "# Design: <Screen name>" title');
    if (!doc.screenId) at('missing "Screen id: <id>" line');
    else if (doc.file !== `${doc.screenId}.md`) at(`Screen id "${doc.screenId}" does not match the file name "${doc.file}"`);
    if (!/^Owner: Design \(a fake role\)\./m.test(doc.text)) at('missing "Owner: Design (a fake role)." line');
    if (doc.elements.length < 4) at(`at least 4 elements required, found ${doc.elements.length}`);
    if (doc.behaviourIds.length < 3) at(`at least 3 behaviour lines required, found ${doc.behaviourIds.length}`);
  }
  const seen = new Set<string>();
  for (const id of doc.behaviourIds) {
    if (seen.has(id)) at(`duplicate behaviour id ${id}`);
    seen.add(id);
  }
  // only refuse unknown testids when the design is not marked as planted
  if (!doc.planted.includes('missing-testids')) {
    for (const id of doc.elements) if (!known(id, k)) at(`testid "${id}" is not in the app`);
  }
  return problems;
}

// Duplicate § ids inside one markdown document.
export function checkDocIds(file: string, text: string): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/^§(\d+\.\d+)/gm)) {
    if (seen.has(m[1])) problems.push(`${file}: duplicate section id §${m[1]}`);
    seen.add(m[1]);
  }
  return problems;
}

// --- sources check: validate the base sources ---

const DESIGN_FILES = ['sign-in.md', 'catalog.md', 'product.md', 'cart.md', 'checkout.md', 'order.md', 'order-tracking.md'];
const DOC_FILES = ['prd.md', 'api-spec.md', 'design-notes.md'];

export function sourcesCheck(toolsDirOverride?: string): { problems: string[]; out: string } {
  const base = toolsDirOverride ? fromRoot(toolsDirOverride) : toolsDir();
  const k = knownTestIds();
  const problems: string[] = [];

  // the three docs: ids unique inside each file
  for (const f of DOC_FILES) {
    const p = path.join(base, 'docs', f);
    if (!fs.existsSync(p)) {
      problems.push(`docs/${f}: missing`);
      continue;
    }
    problems.push(...checkDocIds(`docs/${f}`, fs.readFileSync(p, 'utf8')));
  }

  // the seven designs: shape, ids, real testids
  for (const f of DESIGN_FILES) {
    const p = path.join(base, 'designs', f);
    if (!fs.existsSync(p)) {
      problems.push(`designs/${f}: missing`);
      continue;
    }
    problems.push(...checkDesign(parseDesign(f, fs.readFileSync(p, 'utf8')), k, true));
  }
  return { problems, out: problems.length ? '' : 'sources ok' };
}

// --- sources effective: base + overlay into an output folder ---

export type EffectiveFile = { path: string; origin: 'base' | 'overlay-replaced' | 'overlay-added'; sha256: string; planted?: string[] };

// The structural overlay rules (existence, .md-only, no escape) live in
// validateScenario (control/scenario.ts); sourcesEffective re-collects the
// files after validation passed.

export function sourcesEffective(scenarioName: string, outDir: string, scenariosDirOverride?: string, toolsDirOverride?: string): { problems: string[] } {  const base = toolsDirOverride ? fromRoot(toolsDirOverride) : toolsDir();
  // an explicit dir (the gates' fixtures) is used as given; without one the
  // scenario resolves through the one choke point (repository first, then the
  // owner's custom folder)
  const found = findScenario(scenarioName, scenariosDirOverride ? fromRoot(scenariosDirOverride) : undefined);
  if (!found) return { problems: [`unknown scenario: ${scenarioName}`] };
  const { file, sc } = loadScenario(scenarioName, found.dir);
  const problems: string[] = validateScenario(sc, scenarioName, file, loadRegistry());

  // gather the overlay entries (the structural rules were already checked by
  // validateScenario, so only re-collect the files here; a duplicate problem
  // would be noise)
  const collect = (rel: string | undefined): { name: string; abs: string }[] => {
    if (!rel) return [];
    const target = path.resolve(path.dirname(file), rel);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) return [];
    const entries: { name: string; abs: string }[] = [];
    for (const e of fs.readdirSync(target, { withFileTypes: true })) {
      if (e.isDirectory() || fs.lstatSync(path.join(target, e.name)).isSymbolicLink() || !e.name.endsWith('.md')) continue;
      entries.push({ name: e.name, abs: path.join(target, e.name) });
    }
    return entries;
  };
  const designEntries = collect(sc.designs);
  const docEntries = collect(sc.docs);
  if (problems.length) return { problems };

  const designByName = new Map(designEntries.map((e) => [e.name, e]));
  const docByName = new Map(docEntries.map((e) => [e.name, e]));

  const files: EffectiveFile[] = [];
  const write = (rel: string, absSource: string, origin: EffectiveFile['origin'], planted?: string[]) => {
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(absSource, dest);
    files.push({ path: rel, origin, sha256: crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex'), ...(planted ? { planted } : {}) });
  };

  // docs: prd.md / api-spec.md / design-notes.md are replaced by the same name, other names are added
  for (const f of fs.readdirSync(path.join(base, 'docs')).filter((n) => n.endsWith('.md')).sort()) {
    const ov = docByName.get(f);
    write(`docs/${f}`, ov ? ov.abs : path.join(base, 'docs', f), ov ? 'overlay-replaced' : 'base');
  }
  for (const e of docEntries) {
    if (!DOC_FILES.includes(e.name)) write(`docs/${e.name}`, e.abs, 'overlay-added');
  }

  // designs: same name replaces, new name adds
  for (const f of fs.readdirSync(path.join(base, 'designs')).filter((n) => n.endsWith('.md')).sort()) {
    const ov = designByName.get(f);
    write(`designs/${f}`, ov ? ov.abs : path.join(base, 'designs', f), ov ? 'overlay-replaced' : 'base');
  }
  const addedDesigns: { name: string; abs: string }[] = [];
  for (const e of designEntries) {
    if (!fs.existsSync(path.join(base, 'designs', e.name))) {
      addedDesigns.push(e);
      write(`designs/${e.name}`, e.abs, 'overlay-added');
    }
  }
  void addedDesigns; // (kept for clarity: the write above already recorded them)

  // now the effective checks: shape/ids of the WRITTEN files (base files were
  // already checked by `sources check`, but check again - cheap and uniform)
  const k = knownTestIds();
  const written = fs.readdirSync(path.join(outDir, 'designs')).map((n) => n);
  for (const f of written) {
    const doc = parseDesign(f, fs.readFileSync(path.join(outDir, 'designs', f), 'utf8'));
    problems.push(...checkDesign({ ...doc, file: `designs/${f}` }, k, false));
  }
  for (const f of fs.readdirSync(path.join(outDir, 'docs'))) {
    problems.push(...checkDocIds(`docs/${f}`, fs.readFileSync(path.join(outDir, 'docs', f), 'utf8')));
  }
  // record the planted markers on the added designs that carry them
  for (const f of written) {
    const doc = parseDesign(f, fs.readFileSync(path.join(outDir, 'designs', f), 'utf8'));
    if (doc.planted.length) {
      const entry = files.find((x) => x.path === `designs/${f}`);
      if (entry) entry.planted = doc.planted;
    }
  }
  if (problems.length) return { problems };

  // the manifest of this run: what this command wrote (older output is removed
  // file by file; foreign files are never touched)
  const manifestPath = path.join(outDir, '.sources-manifest.json');
  if (fs.existsSync(manifestPath)) {
    for (const rel of JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as string[]) {
      const p = path.join(outDir, rel);
      if (fs.existsSync(p)) fs.rmSync(p, { force: true });
    }
  }
  fs.mkdirSync(path.join(outDir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'designs'), { recursive: true });
  files.sort((a, b) => a.path.localeCompare(b.path));
  fs.writeFileSync(manifestPath, JSON.stringify([...files.map((f) => f.path), 'sources.json', '.sources-manifest.json'], null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'sources.json'), JSON.stringify({ scenario: scenarioName, files }, null, 2) + '\n');
  return { problems: [] };
}
