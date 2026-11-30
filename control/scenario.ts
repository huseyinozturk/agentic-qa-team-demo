// Scenarios: named, complete settings of every knob. Listing, validation against
// the bug registry, and applying (setting the state and the clock).
import fs from 'node:fs';
import path from 'node:path';
import { loadYaml, scenariosDir, scenariosLocalDir, bugsRegistryFile, isDate } from './lib.ts';
import { loadRegistry, type RegistryEntry } from './registry.ts';

export type ScenarioFile = {
  name?: string;
  description?: string;
  clock?: string;
  backend?: { modes?: string[]; bugs?: string[] };
  integrations?: { payment?: { mode?: string }; sellers?: { mode?: string }; shipping?: { mode?: string }; [key: string]: unknown };
  surfaces?: Record<string, { bugs?: string[]; changes?: string[] }>;
  tracker?: string;
  chat?: string;
  designs?: string;
  docs?: string;
};

// The modes each integration accepts (phase 3A: payment and sellers; phase 3B adds shipping).
export const PAYMENT_MODES = ['none', 'decline', 'timeout', 'duplicate-webhook', 'delayed-webhook', 'three-ds-required', 'refund-fails', 'injected-memo', 'late-approval'];
export const SELLERS_MODES = ['none', 'stale-feed', 'malformed-record', 'wrong-currency', 'duplicate-sku', 'injected-description', 'outage'];
export const SHIPPING_MODES = ['none', 'delayed-scans', 'lost-package', 'tracking-regression', 'address-rejected', 'create-timeout', 'outage'];

// The scenario folders: the repository's first, then the owner's custom folder
// (scenarios-local/, no answer key). A name that exists in both resolves to
// the repository one. An explicit dir argument (the gates' test fixtures) is
// always used as given - the custom folder is only consulted through the
// no-argument calls, the one choke point every tool goes through.
export function listScenarios(dir?: string): string[] {
  if (dir !== undefined) return listOne(dir);
  const names = new Set(listOne(scenariosDir()));
  for (const n of listOne(scenariosLocalDir())) names.add(n); // a repo name wins
  return [...names].sort();
}

function listOne(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'scenario.yaml')))
    .map((e) => e.name)
    .sort();
}

// Where a scenario lives: { file, dir, custom } or null when it does not exist.
export function findScenario(name: string, dir?: string): { file: string; dir: string; custom: boolean } | null {
  if (dir !== undefined) {
    const file = path.join(dir, name, 'scenario.yaml');
    return fs.existsSync(file) ? { file, dir, custom: false } : null;
  }
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(name)) return null; // a name never crosses into ".."
  const repoDir = scenariosDir();
  const repoFile = path.join(repoDir, name, 'scenario.yaml');
  if (fs.existsSync(repoFile)) return { file: repoFile, dir: repoDir, custom: false };
  const localDir = scenariosLocalDir();
  const localFile = path.join(localDir, name, 'scenario.yaml');
  if (fs.existsSync(localFile)) return { file: localFile, dir: localDir, custom: true };
  return null;
}

// The folder a scenario lives in, through the one choke point (repository
// first, then the custom folder; an explicit dir is used as given). Everything
// that looks for a scenario's scenario.yaml / expected.yaml by path goes
// through this - callers that take an explicit folder must pass
// path.dirname(scenarioDir(name)), never scenariosDir(). Unknown: throws.
export function scenarioDir(name: string, dir?: string): string {
  const found = findScenario(name, dir);
  if (!found) throw new Error(`unknown scenario: ${name}`);
  return path.dirname(found.file);
}

export function loadScenario(name: string, dir?: string): { file: string; sc: ScenarioFile } {
  const found = findScenario(name, dir);
  if (!found) throw new Error(`unknown scenario: ${name}`);
  return { file: found.file, sc: loadYaml<ScenarioFile>(found.file) };
}

// Every problem, one per line, naming the offending value.
export function validateScenario(
  sc: ScenarioFile,
  folder: string,
  file: string,
  registry: RegistryEntry[],
): string[] {
  const problems: string[] = [];
  if (!sc.name) problems.push('missing name');
  else if (sc.name !== folder) problems.push(`scenario name "${sc.name}" does not match folder "${folder}"`);
  if (!sc.description) problems.push('missing description');
  if (!sc.clock) problems.push('missing clock');
  else if (!isDate(sc.clock)) problems.push(`invalid clock: ${sc.clock}`);
  const byId = new Map(registry.map((e) => [e.id, e]));
  for (const id of sc.backend?.modes ?? []) {
    const e = byId.get(id);
    if (!e) problems.push(`unknown mode id: ${id}`);
    else if (e.kind !== 'mode') problems.push(`not a mode: ${id}`);
  }
  const surfaceBugs = Object.values(sc.surfaces ?? {}).flatMap((s) => s?.bugs ?? []);
  for (const id of [...(sc.backend?.bugs ?? []), ...surfaceBugs]) {
    const e = byId.get(id);
    if (!e) problems.push(`unknown bug id: ${id}`);
    else if (e.kind !== 'bug') problems.push(`not a bug: ${id}`);
  }
  // a change is switched on in the same surfaces lists, under changes
  const surfaceChanges = Object.values(sc.surfaces ?? {}).flatMap((s) => s?.changes ?? []);
  for (const id of surfaceChanges) {
    const e = byId.get(id);
    if (!e) problems.push(`unknown change id: ${id}`);
    else if (e.kind !== 'change') problems.push(`not a change: ${id}`);
  }
  const paymentMode = sc.integrations?.payment?.mode;
  if (paymentMode !== undefined && !PAYMENT_MODES.includes(paymentMode))
    problems.push(`integrations.payment.mode "${paymentMode}" is not a payment mode`);
  const sellersMode = sc.integrations?.sellers?.mode;
  if (sellersMode !== undefined && !SELLERS_MODES.includes(sellersMode))
    problems.push(`integrations.sellers.mode "${sellersMode}" is not a sellers mode`);
  const shippingMode = sc.integrations?.shipping?.mode;
  if (shippingMode !== undefined && !SHIPPING_MODES.includes(shippingMode))
    problems.push(`integrations.shipping.mode "${shippingMode}" is not a shipping mode`);
  for (const key of ['tracker', 'chat'] as const) {
    const rel = sc[key];
    if (rel !== undefined && !fs.existsSync(path.join(path.dirname(file), rel)))
      problems.push(`missing ${key} overlay: ${rel}`);
  }
  // docs/designs overlays: a folder of .md files inside the scenario folder
  for (const key of ['designs', 'docs'] as const) {
    const rel = sc[key];
    if (rel === undefined) continue;
    const scenDir = path.dirname(file);
    const target = path.resolve(scenDir, rel);
    const relInside = path.relative(scenDir, target);
    if (relInside.startsWith('..') || path.isAbsolute(relInside) || rel.split('/').includes('..')) {
      problems.push(`overlay path leaves the scenario folder: ${rel}`);
      continue;
    }
    // a symlink that leaves the scenario folder is an escape too
    let escaped = false;
    let cur = scenDir;
    for (const part of relInside.split(path.sep)) {
      cur = path.join(cur, part);
      if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) {
        escaped = true;
        break;
      }
    }
    if (escaped) {
      problems.push(`overlay path leaves the scenario folder: ${rel}`);
      continue;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      problems.push(`missing ${key} overlay: ${rel}`);
      continue;
    }
    for (const e of fs.readdirSync(target, { withFileTypes: true })) {
      if (e.isDirectory()) {
        problems.push(`overlay folder may only contain .md files: ${e.name}`);
        continue;
      }
      const abs = path.join(target, e.name);
      if (fs.lstatSync(abs).isSymbolicLink() || !e.name.endsWith('.md')) {
        problems.push(`overlay folder may only contain .md files: ${e.name}`);
      }
    }
  }
  return problems;
}

// Validate and apply a scenario. Returns the normalized clock it sets.
// Throws with one problem per line if anything is invalid.
export function applyScenario(name: string, dir?: string, registryFile = bugsRegistryFile()): string {
  const { file, sc } = loadScenario(name, dir);
  const problems = validateScenario(sc, name, file, loadRegistry(registryFile));
  if (problems.length) throw new Error(problems.join('\n'));
  return new Date(sc.clock as string).toISOString();
}
