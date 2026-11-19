// Scenarios: named, complete settings of every knob. Listing, validation against
// the bug registry, and applying (setting the state and the clock).
import fs from 'node:fs';
import path from 'node:path';
import { loadYaml, scenariosDir, bugsRegistryFile, isDate } from './lib.ts';
import { loadRegistry, type RegistryEntry } from './registry.ts';

export type ScenarioFile = {
  name?: string;
  description?: string;
  clock?: string;
  backend?: { modes?: string[]; bugs?: string[] };
  integrations?: { payment?: { mode?: string }; sellers?: { mode?: string }; shipping?: { mode?: string }; [key: string]: unknown };
  surfaces?: Record<string, { bugs?: string[] }>;
  tracker?: string;
  chat?: string;
  designs?: string;
  docs?: string;
};

// The modes each integration accepts (phase 3A: payment and sellers; phase 3B adds shipping).
export const PAYMENT_MODES = ['none', 'decline', 'timeout', 'duplicate-webhook', 'delayed-webhook', 'three-ds-required', 'refund-fails', 'injected-memo'];
export const SELLERS_MODES = ['none', 'stale-feed', 'malformed-record', 'wrong-currency', 'duplicate-sku', 'injected-description', 'outage'];
export const SHIPPING_MODES = ['none', 'delayed-scans', 'lost-package', 'tracking-regression', 'address-rejected', 'create-timeout', 'outage'];

export function listScenarios(dir = scenariosDir()): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'scenario.yaml')))
    .map((e) => e.name)
    .sort();
}

export function loadScenario(name: string, dir = scenariosDir()): { file: string; sc: ScenarioFile } {
  const file = path.join(dir, name, 'scenario.yaml');
  if (!fs.existsSync(file)) throw new Error(`unknown scenario: ${name}`);
  return { file, sc: loadYaml<ScenarioFile>(file) };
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
export function applyScenario(name: string, dir = scenariosDir(), registryFile = bugsRegistryFile()): string {
  const { file, sc } = loadScenario(name, dir);
  const problems = validateScenario(sc, name, file, loadRegistry(registryFile));
  if (problems.length) throw new Error(problems.join('\n'));
  return new Date(sc.clock as string).toISOString();
}
