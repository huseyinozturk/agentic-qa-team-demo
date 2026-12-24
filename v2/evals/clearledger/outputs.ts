// What both ClearLedger evaluations (bench-only) share about their results: a
// checked output folder, where a run came from, and text that is safe to keep.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../../../control/lib.ts';
import { redact } from '../../../scripts/redact.ts';
import { unlinkRegularFile, writeRegularFileAtomic } from '../../orchestrator/safe-fs.ts';

const MAX_LINE_CHARS = 300;

export const sha256 = (value: Buffer | string): string => crypto.createHash('sha256').update(value).digest('hex');
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether `child` is `parent` or lies below it. `..out` is an ordinary name; only `..` itself leads out. */
export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Refuses a path that is a symlink or lies behind one, and returns the deepest
 * part of it that exists. Only a link directly below the root is followed, as
 * macOS has for `/tmp` and `/var`: nobody but the administrator can make one there.
 */
export function refuseLinks(target: string, what: string): string {
  const abs = path.resolve(target);
  const { root } = path.parse(abs);
  let existing = root;
  for (const segment of path.relative(root, abs).split(path.sep).filter(Boolean)) {
    const current = path.join(existing, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) break;
    if (stat.isSymbolicLink() && (existing !== root || current === abs)) throw new Error(`${what} must not be a symlink or lie behind one`);
    existing = current;
    if (!stat.isDirectory() && !stat.isSymbolicLink()) break;
  }
  return existing;
}

/**
 * The path as the disk names it, also when its last part does not exist yet.
 * `native` gives the letter case of the disk: macOS opens `/WS` and `/ws` as one folder.
 */
export function realPathOf(target: string): string {
  const abs = path.resolve(target);
  let existing = abs;
  while (fs.lstatSync(existing, { throwIfNoEntry: false }) === undefined && path.dirname(existing) !== existing) existing = path.dirname(existing);
  return path.join(fs.realpathSync.native(existing), path.relative(existing, abs));
}

/** One spelling for a name that does not exist yet, on systems whose disks take `WS` and `ws` for the same. */
const foldCase = (file: string): string =>
  (process.platform === 'darwin' || process.platform === 'win32' ? file.normalize('NFC').toLowerCase() : file);

/**
 * The folder the results go to, created if missing, without the results of an
 * earlier run. The results name the seeded bugs, so they never go into the
 * repository or into a folder an agent can read, nor create such a folder.
 */
export function prepareOutDir(outDir: string, stale: readonly string[], refused: ReadonlyArray<readonly [string, string]> = []): string {
  if (typeof outDir !== 'string' || outDir.trim() === '' || outDir.includes('\0')) throw new Error('--out-dir must be the path of a folder');
  if (!fs.statSync(refuseLinks(outDir, '--out-dir')).isDirectory()) throw new Error('--out-dir must be a folder, not a file');
  const target = realPathOf(outDir);
  for (const [name, dir] of [['repository', ROOT], ...refused] as const) {
    if (isInside(foldCase(realPathOf(dir)), foldCase(target))) throw new Error(`--out-dir must be outside the ${name}`);
  }
  fs.mkdirSync(target, { recursive: true });
  for (const name of stale) unlinkRegularFile(target, name);
  return target;
}

export const writeOutput = (outDir: string, name: string, content: string): string => writeRegularFileAtomic(outDir, name, content);

export const toJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** One table cell: a pipe or a line break would break the table. */
export const cell = (value: string): string => value.replace(/\\/g, '\\\\').replaceAll('|', '\\|').replace(/\s*\r?\n\s*/g, ' ');

/** The commit that ran, and whether anything the result depends on differed from it. */
export function gitState(): { git_commit: string | null; git_dirty: boolean | null } {
  const git = (...args: string[]): string | null => {
    const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: 10_000 });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const commit = git('rev-parse', 'HEAD');
  const changes = git('status', '--porcelain', '--', 'demo-app', 'v2', 'control', 'runner', 'scripts', 'package.json', 'package-lock.json');
  return {
    git_commit: commit !== null && /^[0-9a-f]{40,64}$/.test(commit) ? commit : null,
    git_dirty: changes === null ? null : changes !== '',
  };
}

/**
 * Text of a run for a report: no secret, no path of this machine, one line. The
 * folders are the ones only this run knows, such as its workspace.
 */
export function reportLine(text: string, folders: Readonly<Record<string, string>> = {}): string {
  const names: Array<[string, string]> = [];
  for (const [folder, name] of [...Object.entries(folders), [ROOT, '<repo>'], [os.tmpdir(), '<tmp>'], [os.homedir(), '<home>']] as const) {
    names.push([path.resolve(folder), name]);
    if (fs.existsSync(folder)) names.push([fs.realpathSync(folder), name]);
  }
  let out = text;
  // The longest first, so that a folder inside another one keeps its own name.
  for (const [folder, name] of names.sort((a, b) => b[0].length - a[0].length)) {
    if (folder !== path.parse(folder).root) out = out.split(folder).join(name);
  }
  const line = redact(out).text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
}
