// Which cases are `unverified`, for everybody who must not take one for a pass
// (docs/adr/stage5-packet-decomposition.md, "`unverified` is a state of its own").
//
// The state means that Stage 5 used up its rounds without one accepted run of the
// spec. Stage 6 leaves such a spec out, the exit code is never green, and the
// report names the case. All of them ask this module, so they cannot disagree.
import fs from 'node:fs';
import path from 'node:path';
import { parseSpecHeader } from '../../../runner/src/webflows.ts';
import { validateAutomationManifest } from '../../schemas.ts';
import { plainObjects, readJsonFile, readRegularFile } from '../safe-fs.ts';

const AUTOMATION_DIR = 'work/automation';

export type UnverifiedCase = {
  case_id: string;
  kind: string;
  area: string;
  /** The draft, when one was written. */
  spec_path: string | null;
  reason: string;
};

export type UnverifiedInspection = {
  cases: UnverifiedCase[];
  /** Manifests nobody can read or that break their schema, so nobody knows whether they hold an unverified case. */
  problems: string[];
};

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);

/** Every unverified entry of a manifest. It asks for nothing else, so a manifest with another fault still names them. */
export function unverifiedEntries(manifest: unknown): UnverifiedCase[] {
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return [];
  const { kind, area, specs } = manifest as Record<string, unknown>;
  return plainObjects<Record<string, unknown>>(specs).filter((entry) => entry.state === 'unverified').map((entry) => ({
    case_id: text(entry.case_id, '(no case id)'),
    kind: text(kind),
    area: text(area),
    spec_path: typeof entry.spec_path === 'string' ? entry.spec_path : null,
    reason: text(entry.unverified_reason).trim() || 'no reason was recorded',
  }));
}

/**
 * Reads `work/automation/*.json` without following a link. Only a missing folder
 * means "none": a link, a file that breaks the schema of a manifest, or any other
 * read error is a problem, because it could hide an unverified case. The cases
 * that such a file does name are listed next to the problem.
 */
export function inspectUnverifiedCases(workspaceDir: string): UnverifiedInspection {
  const root = path.resolve(workspaceDir);
  let current = root;
  for (const segment of ['', ...AUTOMATION_DIR.split('/')]) {
    current = path.join(current, segment);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(current, { throwIfNoEntry: false });
    } catch (error) {
      return { cases: [], problems: [`${AUTOMATION_DIR}: ${(error as Error).message}`] };
    }
    if (!stat) return { cases: [], problems: [] };
    // The workspace itself may be reached through a link of the system, such as a temp folder.
    if (current !== root && (stat.isSymbolicLink() || !stat.isDirectory())) return { cases: [], problems: [`${AUTOMATION_DIR} is not a regular directory`] };
  }
  let names: string[];
  try {
    names = fs.readdirSync(current).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    return { cases: [], problems: [`${AUTOMATION_DIR}: ${(error as Error).message}`] };
  }
  const cases = new Map<string, UnverifiedCase>();
  const problems: string[] = [];
  for (const name of names) {
    const manifest = readJsonFile<unknown>(root, `${AUTOMATION_DIR}/${name}`);
    for (const entry of unverifiedEntries(manifest)) cases.set(`${entry.kind}\0${entry.area}\0${entry.case_id}`, entry);
    if (!validateAutomationManifest(manifest).ok) problems.push(`${AUTOMATION_DIR}/${name} is not a readable automation manifest`);
  }
  return { cases: [...cases.values()].sort((a, b) => (a.case_id < b.case_id ? -1 : a.case_id > b.case_id ? 1 : 0)), problems };
}

/**
 * Drafts of unverified cases that name another case in their header. A run picks
 * specs by that header, so leaving out the case id would not leave out the file.
 */
export function misnamedDrafts(workspaceDir: string, cases: readonly UnverifiedCase[]): string[] {
  const excluded = new Set(cases.map((entry) => entry.case_id));
  return cases.flatMap((entry) => {
    const source = entry.spec_path === null ? null : readRegularFile(workspaceDir, entry.spec_path);
    if (source === null) return [];
    const { caseId } = parseSpecHeader(source);
    return !caseId || excluded.has(caseId) ? [] : [`${entry.spec_path} is the draft of ${entry.case_id}, but its header names case ${caseId}`];
  });
}
