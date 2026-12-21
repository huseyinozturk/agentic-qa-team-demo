// Stage-limited runs and upstream staleness detection
// (docs/real-world-adoption.md section 1 "Two loops" and "Roles are modular",
// section 3 "Stage-limited runs").
//
// Pure stage-range resolution plus workspace source hashing over safe-fs.ts.
// The orchestrator records source hashes on every completed job so a later
// stage-limited run can prove that skipped upstream outputs are still current.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PipelineStage } from './state.ts';
import type { TargetProfile } from '../profile.ts';
import { readOptionalRegularFileBytes } from './safe-fs.ts';

export const RUN_STAGES = [
  'watcher',
  'strategist',
  'analyst',
  'testability',
  'automation',
  'execution',
  'triage',
  'repair',
  'audit',
  'verify',
] as const;

export type RunStage = (typeof RUN_STAGES)[number];

export type StageRange = {
  from: RunStage;
  to: RunStage;
  stoppedEarly: boolean;
  automationKind?: 'api' | 'web';
};

export type StaleInputReport = {
  stage: RunStage;
  jobId: string;
  outputPath: string;
  reason: string;
  changedSources: string[];
};

type StageSelector = { stage: RunStage; automationKind?: 'api' | 'web' };

const STAGE_ALIASES: Record<string, StageSelector> = {
  watcher: { stage: 'watcher' },
  strategist: { stage: 'strategist' },
  analyst: { stage: 'analyst' },
  testability: { stage: 'testability' },
  'testability-judge': { stage: 'testability' },
  automation: { stage: 'automation' },
  'automation-api': { stage: 'automation', automationKind: 'api' },
  'automation-web': { stage: 'automation', automationKind: 'web' },
  execution: { stage: 'execution' },
  triage: { stage: 'triage' },
  'triage-drafter': { stage: 'triage' },
  repair: { stage: 'repair' },
  'repair-proposer': { stage: 'repair' },
  audit: { stage: 'audit' },
  auditor: { stage: 'audit' },
  verify: { stage: 'verify' },
};

const LOOP_PRESETS: Record<string, { from: RunStage; to: RunStage }> = {
  authoring: { from: 'watcher', to: 'automation' },
  execution: { from: 'execution', to: 'verify' },
};

const ALLOWED_STAGES = Object.keys(STAGE_ALIASES).join(', ');
const ALLOWED_LOOPS = Object.keys(LOOP_PRESETS).join(', ');

export function stageIndex(stage: RunStage): number {
  const index = RUN_STAGES.indexOf(stage);
  if (index < 0) throw new Error(`unknown stage "${String(stage)}" (allowed: ${RUN_STAGES.join(', ')})`);
  return index;
}

export function expectedPipelineStageFor(stage: RunStage): PipelineStage {
  switch (stage) {
    case 'watcher':
    case 'strategist':
      return 'watch_and_strategy';
    case 'analyst':
      return 'analysis';
    case 'testability':
      return 'testability';
    case 'automation':
      return 'automation';
    case 'execution':
      return 'execution';
    case 'triage':
      return 'triage';
    case 'repair':
      return 'repair';
    case 'audit':
      return 'audit';
    case 'verify':
      return 'completed';
  }
}

function parseStageSelector(flag: string, value: unknown): StageSelector {
  if (typeof value !== 'string' || !Object.hasOwn(STAGE_ALIASES, value)) {
    throw new Error(`unknown ${flag} value "${String(value)}" (allowed: ${ALLOWED_STAGES})`);
  }
  return STAGE_ALIASES[value];
}

export function resolveStageRange(
  opts: {
    from?: string;
    to?: string;
    only?: string;
    loop?: string;
    profile?: TargetProfile;
  },
  profileArg?: TargetProfile,
): StageRange {
  const profile = profileArg ?? opts.profile;
  const hasOnly = opts.only !== undefined;
  const hasLoop = opts.loop !== undefined;
  const hasFrom = opts.from !== undefined;
  const hasTo = opts.to !== undefined;

  if (hasOnly && (hasFrom || hasTo || hasLoop)) {
    throw new Error('--only cannot be combined with --from, --to or --loop');
  }
  if (hasLoop && (hasFrom || hasTo || hasOnly)) {
    throw new Error('--loop cannot be combined with --from, --to or --only');
  }

  if (hasLoop) {
    if (typeof opts.loop !== 'string' || !Object.hasOwn(LOOP_PRESETS, opts.loop)) {
      throw new Error(`unknown --loop value "${String(opts.loop)}" (allowed: ${ALLOWED_LOOPS})`);
    }
    const preset = LOOP_PRESETS[opts.loop];
    return { from: preset.from, to: preset.to, stoppedEarly: preset.to !== 'verify' };
  }

  if (hasOnly) {
    const selector = parseStageSelector('--only', opts.only as string);
    if (profile && selector.automationKind) {
      const enabledKind =
        selector.automationKind === 'api' ? profile.surfaces.api.enabled : profile.surfaces.web.enabled;
      if (!enabledKind) {
        throw new Error(`--only ${opts.only} selects a surface disabled by the target profile`);
      }
    }
    return {
      from: selector.stage,
      to: selector.stage,
      stoppedEarly: selector.stage !== 'verify',
      ...(selector.automationKind ? { automationKind: selector.automationKind } : {}),
    };
  }

  const fromSelector = hasFrom ? parseStageSelector('--from', opts.from as string) : { stage: 'watcher' as RunStage };
  const toSelector = hasTo ? parseStageSelector('--to', opts.to as string) : { stage: 'verify' as RunStage };
  if (
    fromSelector.automationKind &&
    toSelector.automationKind &&
    fromSelector.automationKind !== toSelector.automationKind
  ) {
    throw new Error(
      `conflicting automation stages: --from ${opts.from} and --to ${opts.to} select different automation kinds`,
    );
  }
  const automationKind = fromSelector.automationKind ?? toSelector.automationKind;
  if (stageIndex(fromSelector.stage) > stageIndex(toSelector.stage)) {
    throw new Error(
      `invalid stage range: --from ${opts.from ?? fromSelector.stage} comes after --to ${opts.to ?? toSelector.stage}`,
    );
  }
  const enabledAutomationKinds: Array<'api' | 'web'> = [];
  if (profile) {
    if (profile.surfaces.api.enabled) enabledAutomationKinds.push('api');
    if (profile.surfaces.web.enabled) enabledAutomationKinds.push('web');
    if (automationKind) {
      const surfaceEnabled =
        automationKind === 'api' ? profile.surfaces.api.enabled : profile.surfaces.web.enabled;
      if (!surfaceEnabled) {
        throw new Error(
          `automation-${automationKind} is disabled by the target profile (enabled surfaces: ${enabledAutomationKinds.join(', ') || 'none'})`,
        );
      }
    }
  }
  // Stage 6 runs every spec and Stage 8 maps every automation output, so a
  // range that continues past Stage 5 needs both automation roles: one role
  // alone would leave the other kind's outputs unchecked and unmapped. A
  // target profile with only one enabled surface is single-kind by design.
  if (automationKind && stageIndex(toSelector.stage) > stageIndex('automation')) {
    const singleEnabledKind = enabledAutomationKinds.length === 1 ? enabledAutomationKinds[0] : null;
    if (singleEnabledKind !== automationKind) {
      throw new Error(
        `--from automation-${automationKind} runs one Stage 5 role only; a range that continues past Stage 5 needs both automation roles (use --from automation, or end the range at Stage 5)`,
      );
    }
  }
  return {
    from: fromSelector.stage,
    to: toSelector.stage,
    stoppedEarly: toSelector.stage !== 'verify',
    ...(automationKind ? { automationKind } : {}),
  };
}

function normalizeContextPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const slashed = raw.trim().replaceAll('\\', '/');
  if (!slashed || slashed.startsWith('/') || slashed.includes('\0')) return null;
  if (slashed.split('/').includes('..')) return null;
  const normalized = path.posix.normalize(slashed.replace(/^\.\/+/, '')).replace(/\/+$/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

function workspacePathKind(root: string, relative: string): 'file' | 'dir' | 'missing' | 'refused' {
  const segments = relative.split('/').filter(Boolean);
  if (segments.length === 0) return 'refused';
  let current = path.resolve(root);
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'refused';
    }
    if (stat.isSymbolicLink()) return 'refused';
    const last = index === segments.length - 1;
    if (!last && !stat.isDirectory()) return 'refused';
    if (last) return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'refused';
  }
  return 'missing';
}

const sha256 = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * Walk a context directory without following links. Regular files go to
 * `onFile`; a symlink, a special file or an unreadable entry anywhere below
 * the directory goes to `onRefused`, so a link planted inside a source
 * directory is reported instead of silently skipped.
 */
function walkSourceDirectory(
  root: string,
  relativeDir: string,
  onFile: (relative: string) => void,
  onRefused: (relative: string) => void,
): void {
  const lexicalRoot = path.resolve(root);
  const visit = (relative: string): void => {
    const abs = path.join(lexicalRoot, ...relative.split('/'));
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      onRefused(relative);
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = `${relative}/${entry.name}`;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(path.join(abs, entry.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') onRefused(child);
        continue;
      }
      if (stat.isSymbolicLink()) onRefused(child);
      else if (stat.isDirectory()) visit(child);
      else if (stat.isFile()) onFile(child);
      else onRefused(child);
    }
  };
  visit(relativeDir);
}

function collectSourceState(
  workspaceDir: string,
  contextFiles: string[],
): { hashes: Record<string, string>; refused: string[] } {
  const hashes: Record<string, string> = {};
  const refused = new Set<string>();

  const recordFile = (relative: string): void => {
    try {
      const bytes = readOptionalRegularFileBytes(workspaceDir, relative);
      if (bytes !== null) hashes[relative] = sha256(bytes);
    } catch {
      refused.add(relative);
    }
  };

  for (const entry of contextFiles) {
    const relative = normalizeContextPath(entry);
    if (relative === null) {
      refused.add(typeof entry === 'string' && entry.trim() ? entry : '<invalid-context-path>');
      continue;
    }
    const kind = workspacePathKind(workspaceDir, relative);
    if (kind === 'missing') continue;
    if (kind === 'refused') {
      refused.add(relative);
      continue;
    }
    if (kind === 'file') {
      recordFile(relative);
      continue;
    }
    walkSourceDirectory(workspaceDir, relative, recordFile, (refusedPath) => refused.add(refusedPath));
  }

  const sorted: Record<string, string> = {};
  for (const key of Object.keys(hashes).sort()) sorted[key] = hashes[key];
  return { hashes: sorted, refused: [...refused].sort() };
}

/**
 * Hash every regular file named by `contextFiles` (directories contribute
 * their regular files recursively) with SHA-256, keyed by workspace-relative
 * path. Refused or unreadable paths (a symlink or special file named directly
 * or found anywhere inside a context directory) contribute no hash;
 * `diffSourceHashes` always reports them as changed.
 */
export function snapshotSourceHashes(workspaceDir: string, contextFiles: string[]): Record<string, string> {
  return collectSourceState(workspaceDir, contextFiles).hashes;
}

/**
 * Recompute the current source hashes and return the sorted workspace-relative
 * paths that were added, removed, modified or are now refused/unreadable.
 */
export function diffSourceHashes(
  workspaceDir: string,
  contextFiles: string[],
  recorded: Record<string, string>,
): string[] {
  const current = collectSourceState(workspaceDir, contextFiles);
  const changed = new Set<string>(current.refused);
  const recordedKeys = new Set(Object.keys(recorded));
  const currentKeys = new Set(Object.keys(current.hashes));
  for (const key of recordedKeys) {
    if (!currentKeys.has(key) || current.hashes[key] !== recorded[key]) changed.add(key);
  }
  for (const key of currentKeys) {
    if (!recordedKeys.has(key)) changed.add(key);
  }
  return [...changed].sort();
}
