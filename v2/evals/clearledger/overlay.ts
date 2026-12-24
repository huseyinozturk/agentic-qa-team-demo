// Isolated copies of ClearLedger (bench-only). A seeded bug is only ever applied
// to a temporary copy of `demo-app/`; the repository's own application is hashed
// before and after and must not change.
//
// The copy has a neutral name: nothing that sees its path (a log, an error, a
// process list) can tell which bug it holds, or that it holds one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../../control/lib.ts';
import { APP_DIR, type SeededBug } from './registry.ts';

/** What the application's own tests import from outside `demo-app/`. */
const LINKED_FOLDERS = ['v2', 'node_modules', 'control', 'scripts', 'runner'] as const;
/** Runtime state of a local ClearLedger, ignored by git and never part of the application. */
const RUNTIME_STATE = '.data';

export type OverlayOptions = {
  /** At most one bug; none gives a clean copy. */
  bug?: Pick<SeededBug, 'id' | 'patch'>;
  /** Default: the repository's `demo-app/`. */
  appDir?: string;
  /** Link the folders the application's tests need. A server needs none of them. */
  links?: boolean;
};

export type Overlay = {
  /** The temporary folder that holds the copy; everything below it goes away with it. */
  root: string;
  appDir: string;
  remove: () => void;
};

type TreeEntry =
  | { kind: 'dir'; relative: string }
  | { kind: 'file'; relative: string; mode: number }
  | { kind: 'link'; relative: string; target: string };

const inside = (root: string, target: string): boolean => target.startsWith(`${root}${path.sep}`);

/** Every entry of the application in a fixed order, without its runtime state. */
function appTree(appDir: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  const visit = (relativeDir: string): void => {
    for (const name of fs.readdirSync(path.join(appDir, relativeDir)).sort()) {
      if (name === RUNTIME_STATE) continue;
      const relative = path.join(relativeDir, name);
      const abs = path.join(appDir, relative);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) out.push({ kind: 'link', relative, target: fs.readlinkSync(abs) });
      else if (stat.isDirectory()) {
        out.push({ kind: 'dir', relative });
        visit(relative);
      } else if (stat.isFile()) out.push({ kind: 'file', relative, mode: stat.mode & 0o777 });
    }
  };
  visit('');
  return out;
}

/** SHA-256 over the names, modes, link targets and contents of the application. */
export function appTreeSha256(appDir: string = APP_DIR): string {
  const hash = crypto.createHash('sha256');
  for (const entry of appTree(appDir)) {
    const detail = entry.kind === 'file'
      ? `${entry.mode.toString(8)} ${crypto.createHash('sha256').update(fs.readFileSync(path.join(appDir, entry.relative))).digest('hex')}`
      : entry.kind === 'link' ? entry.target : '';
    hash.update(`${JSON.stringify([entry.kind, entry.relative, detail])}\n`);
  }
  return hash.digest('hex');
}

function copyApp(source: string, target: string): void {
  const realSource = fs.realpathSync(source);
  fs.mkdirSync(target);
  for (const entry of appTree(source)) {
    const to = path.join(target, entry.relative);
    if (entry.kind === 'dir') fs.mkdirSync(to);
    else if (entry.kind === 'file') {
      fs.copyFileSync(path.join(source, entry.relative), to);
      fs.chmodSync(to, entry.mode);
    } else {
      // A link that leaves the application is left out. One that stays inside is
      // rebuilt relative to the copy: kept as it is, an absolute one would lead a
      // patch back into the repository.
      let real: string;
      try {
        real = fs.realpathSync(path.join(source, entry.relative));
      } catch {
        continue;
      }
      const inApp = path.relative(realSource, real);
      if (!inside(realSource, real) || inApp.split(path.sep).includes(RUNTIME_STATE)) continue;
      fs.symlinkSync(path.relative(path.dirname(entry.relative), inApp), to);
    }
  }
}

/** How often the clean text of a patch occurs in the application; only 1 can be applied. */
export function patchMatches(patch: SeededBug['patch'], appDir: string = APP_DIR): number {
  return fs.readFileSync(path.join(appDir, patch.file), 'utf8').split(patch.find).length - 1;
}

function applyPatch(appDir: string, bug: NonNullable<OverlayOptions['bug']>): void {
  const file = path.join(appDir, bug.patch.file);
  if (!inside(appDir, path.resolve(file)) || !fs.lstatSync(file).isFile()) {
    throw new Error(`seeded bug ${bug.id}: ${bug.patch.file} is no regular file of the application`);
  }
  const matches = patchMatches(bug.patch, appDir);
  if (matches !== 1) {
    throw new Error(`seeded bug ${bug.id}: its clean text occurs ${matches} times in ${bug.patch.file}; exactly 1 is required`);
  }
  const text = fs.readFileSync(file, 'utf8');
  // A function: `$&` and the like in the replacement are plain text.
  fs.writeFileSync(file, text.replace(bug.patch.find, () => bug.patch.replace));
}

/** Retries: a browser that was just stopped may still be writing its profile. */
const removeFolder = (root: string): void => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// A signal or process.exit() skips every `finally`, so what is still there is
// removed when the process ends.
const live = new Set<string>();
function removeLive(): void {
  for (const root of live) removeFolder(root);
}

export function createOverlay(opts: OverlayOptions = {}): Overlay {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cl-app-')));
  if (live.size === 0) process.on('exit', removeLive);
  live.add(root);
  const remove = (): void => {
    removeFolder(root);
    if (live.delete(root) && live.size === 0) process.off('exit', removeLive);
  };
  try {
    const appDir = path.join(root, 'demo-app');
    copyApp(opts.appDir ?? APP_DIR, appDir);
    // Without it Node would not read the copy's `.ts` files as ES modules.
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
    if (opts.links !== false) {
      for (const name of LINKED_FOLDERS) fs.symlinkSync(path.join(ROOT, name), path.join(root, name));
    }
    if (opts.bug) applyPatch(appDir, opts.bug);
    return { root, appDir, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

/**
 * Runs `use` with an isolated copy and always removes the copy again. A run that
 * changed the source application fails, whatever `use` returned.
 */
export async function withOverlay<T>(opts: OverlayOptions, use: (overlay: Overlay) => Promise<T> | T): Promise<T> {
  const source = opts.appDir ?? APP_DIR;
  const before = appTreeSha256(source);
  let outcome: { value: T } | { error: unknown };
  let overlay: Overlay | null = null;
  try {
    overlay = createOverlay(opts);
    outcome = { value: await use(overlay) };
  } catch (error) {
    outcome = { error };
  } finally {
    overlay?.remove();
  }
  if (appTreeSha256(source) !== before) {
    throw new Error('demo-app/ changed while an isolated copy was in use', 'error' in outcome ? { cause: outcome.error } : undefined);
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
