// Per-job isolated OpenCode XDG runtime directory builder.
// Creates fresh empty XDG_DATA_HOME / XDG_STATE_HOME / XDG_CACHE_HOME /
// XDG_CONFIG_HOME directories under `<controlDir>/opencode-runtime/<job>` and
// copies ONLY authentication metadata (`migration`, `account`, `account_state`,
// `control_account`, `credential`) from the host OpenCode SQLite DB so prior
// sessions, messages, parts, blobs, and projects are NEVER visible to any role.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const AUTH_TABLES = ['migration', 'account', 'account_state', 'control_account', 'credential'] as const;

function safeName(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '__');
}

export type IsolatedOpenCodeHome = {
  rootDir: string;
  dataHome: string;
  stateHome: string;
  cacheHome: string;
  configHome: string;
  dbPath: string;
  copiedCredentialCount: number;
};

export function defaultHostOpenCodeDbPath(): string {
  const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdgData, 'opencode', 'opencode.db');
}

// Copies ONLY the schema DDL + auth tables from `sourceDbPath` into a brand-new
// SQLite database at `destDbPath`. Session/message/project/event/blob tables
// remain completely empty (0 rows).
export function copyAuthOnlySqliteDb(sourceDbPath: string, destDbPath: string): { copiedCredentials: number } {
  if (!fs.existsSync(sourceDbPath)) return { copiedCredentials: 0 };

  fs.mkdirSync(path.dirname(destDbPath), { recursive: true });
  const src = new DatabaseSync(sourceDbPath, { readOnly: true });
  let ddlRows: Array<{ sql: string }>;
  try {
    ddlRows = src
      .prepare(
        `SELECT sql FROM sqlite_master
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
         ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 ELSE 4 END`,
      )
      .all() as Array<{ sql: string }>;
  } finally {
    src.close();
  }

  const dst = new DatabaseSync(destDbPath);
  let copiedCredentials = 0;
  try {
    for (const row of ddlRows) {
      dst.exec(row.sql);
    }
    const existingTables = new Set(
      (
        dst
          .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );
    dst.exec(`ATTACH DATABASE ${JSON.stringify(sourceDbPath)} AS src;`);
    try {
      for (const tbl of AUTH_TABLES) {
        if (!existingTables.has(tbl)) continue;
        dst.exec(`INSERT OR REPLACE INTO main.${tbl} SELECT * FROM src.${tbl};`);
      }
      if (existingTables.has('credential')) {
        const row = dst.prepare(`SELECT COUNT(*) AS c FROM main.credential`).get() as { c: number };
        copiedCredentials = Number(row?.c ?? 0);
      }
    } finally {
      dst.exec('DETACH DATABASE src;');
    }
  } finally {
    dst.close();
  }

  return { copiedCredentials };
}

export function prepareIsolatedOpenCodeHome(opts: {
  controlDir: string;
  jobId: string;
  attempt: number;
  sourceDbPath?: string;
}): IsolatedOpenCodeHome {
  const runtimeParent = path.join(opts.controlDir, 'opencode-runtime');
  fs.mkdirSync(runtimeParent, { recursive: true });
  const prefix = `${safeName(opts.jobId)}-a${opts.attempt}-`;
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(runtimeParent, prefix)));

  const dataHome = path.join(rootDir, 'data');
  const stateHome = path.join(rootDir, 'state');
  const cacheHome = path.join(rootDir, 'cache');
  const configHome = path.join(rootDir, 'config');

  for (const sub of [
    path.join(dataHome, 'opencode'),
    path.join(stateHome, 'opencode'),
    path.join(cacheHome, 'opencode'),
    path.join(configHome, 'opencode'),
  ]) {
    fs.mkdirSync(sub, { recursive: true });
  }

  const dbPath = path.join(dataHome, 'opencode', 'opencode.db');
  const srcDb = opts.sourceDbPath ?? defaultHostOpenCodeDbPath();
  const { copiedCredentials } = copyAuthOnlySqliteDb(srcDb, dbPath);

  return {
    rootDir,
    dataHome,
    stateHome,
    cacheHome,
    configHome,
    dbPath,
    copiedCredentialCount: copiedCredentials,
  };
}

export function cleanupIsolatedOpenCodeHome(home: IsolatedOpenCodeHome): void {
  fs.rmSync(home.rootDir, { recursive: true, force: true });
  const parent = path.dirname(home.rootDir);
  try {
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
      fs.rmdirSync(parent);
    }
  } catch {
    // ignore concurrent cleanup
  }
}

// Resolves a binary name (e.g. `opencode`) to its canonical real path (e.g.
// `/Applications/OpenCode.app/Contents/Resources/opencode-cli`) so the sandbox
// does not even need read access to `~/.local/bin`.
export function resolveCanonicalBin(bin: string): string {
  if (bin.includes(path.sep)) {
    try {
      return fs.realpathSync(bin);
    } catch {
      return bin;
    }
  }
  const r = spawnSync('/usr/bin/which', [bin], { encoding: 'utf8' });
  const found = (r.stdout || '').trim();
  if (r.status === 0 && found) {
    try {
      return fs.realpathSync(found);
    } catch {
      return found;
    }
  }
  return bin;
}
