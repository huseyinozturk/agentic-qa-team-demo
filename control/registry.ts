// The bug and mode registry: loading and validation.
// kind: bug  -> a seeded defect (switched per scenario)
// kind: mode -> a failure mode of a service
import { bugsRegistryFile, loadYaml } from './lib.ts';

export type RegistryEntry = {
  id: string;
  kind: string;
  surface: string;
  summary: string;
  caught_by_cases?: string[];
  expected_failure_class?: string;
  classifier_guess?: string;
  severity?: string;
  ticket?: string;
};

export const KINDS = ['bug', 'mode', 'change'];
export const SURFACES = ['web', 'ios', 'android', 'mobile', 'be', 'integration'];
const CLIENT_SURFACES = ['web', 'ios', 'android', 'mobile'];
export const FAILURE_CLASSES = ['app', 'selector', 'env', 'test', 'driver'];

export function loadRegistry(file = bugsRegistryFile()): RegistryEntry[] {
  return loadYaml<RegistryEntry[]>(file) ?? [];
}

// Every problem, one per entry, naming the offending value.
export function validateRegistry(entries: RegistryEntry[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const e of entries ?? []) {
    if (!e || typeof e !== 'object') {
      problems.push(`registry entry is not a mapping: ${JSON.stringify(e)}`);
      continue;
    }
    for (const f of ['id', 'kind', 'surface', 'summary'] as const)
      if (!e[f]) problems.push(`missing ${f} in entry: ${e.id ?? JSON.stringify(e)}`);
    if (e.id) {
      if (seen.has(e.id)) problems.push(`duplicate id: ${e.id}`);
      seen.add(e.id);
    }
    if (e.kind && !KINDS.includes(e.kind)) problems.push(`invalid kind: ${e.kind} (entry ${e.id})`);
    if (e.surface && !SURFACES.includes(e.surface)) problems.push(`invalid surface: ${e.surface} (entry ${e.id})`);
    // a bug on a client surface must name the cases that catch it
    if (e.id && e.surface && CLIENT_SURFACES.includes(e.surface) && (!Array.isArray(e.caught_by_cases) || e.caught_by_cases.length === 0))
      problems.push(`${e.id}: surface "${e.surface}" needs a non-empty caught_by_cases`);
    if (e.id && e.classifier_guess !== undefined && !FAILURE_CLASSES.includes(e.classifier_guess))
      problems.push(`${e.id}: classifier_guess "${e.classifier_guess}" is not a failure class`);
  }
  return problems;
}
