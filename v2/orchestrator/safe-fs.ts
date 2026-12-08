// Workspace-confined reads for reports.
//
// Reports are written by the orchestrator, but they read workspace files that
// agents can write. A report must never follow a symlink out of the workspace
// and never read a special file, so every helper here refuses anything that is
// not a strictly regular file whose real path stays inside the given root.
// Like the sandbox's own check (`assertNoWorkspaceSymlinkEscape`), a symlink
// in any segment below the root is refused, even one that points back inside.
import fs from 'node:fs';
import path from 'node:path';

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function realRoot(root: string): string {
  const abs = path.resolve(root);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/** A root-relative path with no absolute form, no `..` segment and no NUL byte, resolved lexically. */
function lexicalTarget(lexicalRoot: string, relative: string): string | null {
  if (!relative || path.isAbsolute(relative) || relative.includes('\0')) return null;
  const normalized = relative.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.split('/').includes('..')) return null;
  const abs = path.resolve(lexicalRoot, normalized);
  if (abs === lexicalRoot || !inside(lexicalRoot, abs)) return null;
  return abs;
}

/** True when no existing segment between the root and `abs` (inclusive) is a symlink. */
function noSymlinkSegments(lexicalRoot: string, abs: string): boolean {
  let current = lexicalRoot;
  for (const segment of path.relative(lexicalRoot, abs).split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return false;
    } catch {
      return true; // the rest does not exist yet
    }
  }
  return true;
}

/** Resolve a workspace-relative path and prove it is a regular file inside it. */
export function resolveRegularFile(root: string, relative: string): string | null {
  const lexicalRoot = path.resolve(root);
  const canonicalRoot = realRoot(lexicalRoot);
  const abs = lexicalTarget(lexicalRoot, relative);
  if (!abs || !noSymlinkSegments(lexicalRoot, abs)) return null;
  try {
    // lstat: a symlink is never a regular file, even when it points back inside.
    if (!fs.lstatSync(abs).isFile()) return null;
    const real = fs.realpathSync(abs);
    if (!inside(canonicalRoot, real)) return null;
    return abs;
  } catch {
    return null;
  }
}

export function readRegularFile(root: string, relative: string): string | null {
  const abs = resolveRegularFile(root, relative);
  if (!abs) return null;
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

export function readJsonFile<T>(root: string, relative: string): T | null {
  const text = readRegularFile(root, relative);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** A directory directly named by `relativeDir`, with no symlink in its path. */
function safeDirectory(root: string, relativeDir: string): { dir: string; canonicalRoot: string } | null {
  const lexicalRoot = path.resolve(root);
  const canonicalRoot = realRoot(lexicalRoot);
  const dir = lexicalTarget(lexicalRoot, relativeDir);
  if (!dir || !noSymlinkSegments(lexicalRoot, dir)) return null;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return null;
    if (!inside(canonicalRoot, fs.realpathSync(dir))) return null;
  } catch {
    return null;
  }
  return { dir, canonicalRoot };
}

/** Regular files directly in `relativeDir` with the given suffix, sorted by name. */
export function listRegularFiles(root: string, relativeDir: string, suffix: string): Array<{ name: string; abs: string }> {
  const safe = safeDirectory(root, relativeDir);
  if (!safe) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safe.dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ name: string; abs: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
    const abs = path.join(safe.dir, entry.name);
    try {
      if (!fs.lstatSync(abs).isFile()) continue;
      if (!inside(safe.canonicalRoot, fs.realpathSync(abs))) continue;
    } catch {
      continue;
    }
    out.push({ name: entry.name, abs });
  }
  return out;
}

/** Directories directly in `relativeDir`, sorted by name. A symlink is never a directory here. */
export function listDirectories(root: string, relativeDir: string): Array<{ name: string; abs: string }> {
  const safe = safeDirectory(root, relativeDir);
  if (!safe) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(safe.dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ name: string; abs: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const abs = path.join(safe.dir, entry.name);
    try {
      if (!fs.lstatSync(abs).isDirectory()) continue;
      if (!inside(safe.canonicalRoot, fs.realpathSync(abs))) continue;
    } catch {
      continue;
    }
    out.push({ name: entry.name, abs });
  }
  return out;
}

/**
 * Every regular file below `relativeDir`, recursively. A symlink in any
 * segment (including a directory link) is skipped, and every real path must
 * stay inside the canonical root. Sorted by workspace-relative path.
 */
export function walkRegularFiles(
  root: string,
  relativeDir: string,
  accept: (name: string) => boolean = () => true,
): Array<{ relative: string; abs: string }> {
  const lexicalRoot = path.resolve(root);
  const safe = safeDirectory(root, relativeDir);
  if (!safe) return [];
  const out: Array<{ relative: string; abs: string }> = [];
  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        visit(abs);
        continue;
      }
      if (!stat.isFile() || !accept(entry.name)) continue;
      try {
        if (!inside(safe.canonicalRoot, fs.realpathSync(abs))) continue;
      } catch {
        continue;
      }
      out.push({ relative: path.relative(lexicalRoot, abs).split(path.sep).join('/'), abs });
    }
  };
  visit(safe.dir);
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

export function readJsonLines(root: string, relative: string): Array<Record<string, unknown>> {
  const text = readRegularFile(root, relative);
  if (!text) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // A malformed audit line is skipped, never fatal to a report.
    }
  }
  return out;
}

/**
 * Write a workspace-relative file without following a planted link. The
 * orchestrator writes reports into agent-writable `work/`, so a link there
 * must never become a host write. A symlink or a hard-linked file at the
 * target is removed (never written through); a symlink or a non-directory in
 * the parent path is refused. The final open uses O_NOFOLLOW, so a link
 * swapped in after the checks fails the write instead of following it.
 */
export function writeRegularFile(root: string, relative: string, content: string): string {
  const lexicalRoot = path.resolve(root);
  const canonicalRoot = realRoot(lexicalRoot);
  const abs = lexicalTarget(lexicalRoot, relative);
  if (!abs) throw new Error(`unsafe output path: ${relative}`);

  let current = lexicalRoot;
  for (const segment of path.relative(lexicalRoot, path.dirname(abs)).split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    let stat: fs.Stats | null = null;
    try { stat = fs.lstatSync(current); } catch { /* create below */ }
    if (stat === null) {
      fs.mkdirSync(current);
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`unsafe output directory: ${path.relative(lexicalRoot, current)}`);
    }
    if (!inside(canonicalRoot, fs.realpathSync(current))) {
      throw new Error(`output path escapes the workspace: ${path.relative(lexicalRoot, current)}`);
    }
  }

  let existing: fs.Stats | null = null;
  try { existing = fs.lstatSync(abs); } catch { /* new file */ }
  if (existing?.isSymbolicLink() || (existing?.isFile() && existing.nlink > 1)) {
    // Remove the link itself; writing through it could reach a host file.
    fs.unlinkSync(abs);
  } else if (existing && !existing.isFile()) {
    throw new Error(`output path is not a regular file: ${relative}`);
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(abs, flags, 0o644);
  try {
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  return abs;
}
