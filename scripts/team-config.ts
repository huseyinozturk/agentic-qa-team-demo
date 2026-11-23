// The team settings (phase 6D): the model of every role and a lock that
// restricts the team to the Claude login, so no API key can be used and no
// API money can be spent. The file is <MOCK_STATE_DIR>/team.json (git-ignored
// with the rest of the state) or the file named by TEAM_CONFIG.
//
//   node scripts/team-config.ts show [--json]
//   node scripts/team-config.ts set-model <role> <model>
//   node scripts/team-config.ts set-auth <api|subscription>
//   node scripts/team-config.ts lock-api <on|off>
//   node scripts/team-config.ts reset | effective-auth | locked
//
// The roster (docs/qa-team/roster.json) is the default and is never edited;
// the settings only override, for one run, in the arena. The invariant: a
// stored file never has lockApi true together with auth "api" (the lock on
// stores auth subscription; asking for api while locked is refused with a
// message that says locked; a broken or invariant-breaking file is refused
// when read, never silently fixed). Every refusal is exit 2 and leaves the
// file unchanged; a missing file means the defaults.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, stateDir } from '../control/lib.ts';

// the selectable list the UI shows; anything matching MODEL_RE is also valid
export const MODELS = ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const MODEL_RE = /^(opus|sonnet|haiku|claude-[a-z0-9][a-z0-9.-]*(\[[0-9a-z]+\])?)$/;
export const AUTHS = ['api', 'subscription'];

export type TeamFile = { auth?: string; lockApi?: boolean; models?: Record<string, string> };

// the settings file: TEAM_CONFIG when it names a file, else the state folder
export const teamFile = (): string => {
  const env = process.env.TEAM_CONFIG ?? '';
  return env.trim() ? path.resolve(env.trim()) : path.join(stateDir(), 'team.json');
};

type Roster = { roles: Record<string, { model: string; budgetUsd: number }> };
const roster = (): Roster => JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'qa-team', 'roster.json'), 'utf8')) as Roster;
export const roleNames = (): string[] => Object.keys(roster().roles);
const rosterModel = (role: string): string => roster().roles[role]?.model ?? '';
const rosterBudget = (role: string): number => roster().roles[role]?.budgetUsd ?? 0;

// validate one settings value (not the patch rules, which applyPatch handles)
export function validateConfig(c: unknown): { problems: string[]; config: TeamFile } {
  const problems: string[] = [];
  const config: TeamFile = {};
  if (c === null || c === undefined) return { problems, config };
  if (typeof c !== 'object' || Array.isArray(c)) return { problems: ['the settings must be an object'], config };
  const seen: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
    if (v === undefined || v === null) continue; // an absent key is not a value
    seen[k] = v;
  }
  for (const [k, v] of Object.entries(seen)) {
    if (k === 'auth') {
      if (typeof v !== 'string' || !AUTHS.includes(v)) problems.push(`auth must be api or subscription, not "${String(v)}"`);
      else config.auth = v;
    } else if (k === 'lockApi') {
      if (typeof v !== 'boolean') problems.push(`lockApi must be true or false, not "${String(v)}"`);
      else config.lockApi = v;
    } else if (k === 'models') {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) {
        problems.push('models must be an object of role -> model');
        continue;
      }
      const models: Record<string, string> = {};
      for (const [role, model] of Object.entries(v as Record<string, unknown>)) {
        if (!roleNames().includes(role)) {
          problems.push(`unknown role "${role}"`);
          continue;
        }
        if (typeof model !== 'string' || !MODEL_RE.test(model)) {
          problems.push(`the model of ${role} is not valid: "${String(model)}" (opus, sonnet, haiku, or a full claude-... id)`);
          continue;
        }
        models[role] = model;
      }
      config.models = models;
    } else {
      problems.push(`unknown key "${k}"`);
    }
  }
  // the invariant, once the shape is known
  if (config.lockApi === true && config.auth === 'api') {
    problems.push('lockApi true together with auth "api" is not allowed: the lock means the Claude login only');
  }
  return { problems, config };
}

// read the file: null when missing (the defaults), problems when broken
export function readTeam(): { problems: string[]; config: TeamFile | null } {
  const file = teamFile();
  if (!fs.existsSync(file)) return { problems: [], config: null };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { problems: [`${path.relative(ROOT, file)}: not readable (${(e as Error).message})`], config: null };
  }
  const { problems, config } = validateConfig(raw);
  if (problems.length) return { problems: problems.map((p) => `${path.relative(ROOT, file)}: ${p}`), config: null };
  return { problems: [], config };
}

export const effectiveAuth = (config: TeamFile | null): 'api' | 'subscription' =>
  config?.lockApi ? 'subscription' : ((config?.auth as 'api' | 'subscription') ?? 'api');
export const effectiveModel = (role: string, config: TeamFile | null): string => config?.models?.[role] ?? rosterModel(role);

// apply a patch to the current settings; everything is validated before
// anything is written, and the merged file must be valid (the patch rules:
// switching the lock on also stores auth subscription; asking for api while
// locked is refused)
export function applyPatch(patch: Record<string, unknown>): { problems: string[]; config: TeamFile | null } {
  const current = readTeam();
  if (current.problems.length) return { problems: current.problems, config: null };
  const stored: TeamFile = current.config ?? {};
  const problems: string[] = [];
  const merged: TeamFile = {
    auth: stored.auth,
    lockApi: stored.lockApi,
    models: { ...(stored.models ?? {}) },
  };

  if ('models' in patch) {
    if (typeof patch.models !== 'object' || patch.models === null || Array.isArray(patch.models)) {
      problems.push('models must be an object of role -> model');
    } else {
      for (const [role, model] of Object.entries(patch.models as Record<string, unknown>)) {
        if (!roleNames().includes(role)) {
          problems.push(`unknown role "${role}"`);
          continue;
        }
        if (typeof model !== 'string' || !MODEL_RE.test(model)) {
          problems.push(`the model of ${role} is not valid: "${String(model)}" (opus, sonnet, haiku, or a full claude-... id)`);
          continue;
        }
        merged.models[role] = model;
      }
    }
  }

  if ('auth' in patch) {
    if (patch.auth === undefined || patch.auth === null) {
      // an explicit empty value clears the stored auth (the defaults apply)
      merged.auth = undefined;
    } else if (typeof patch.auth !== 'string' || !AUTHS.includes(patch.auth)) {
      problems.push(`auth must be api or subscription, not "${String(patch.auth)}"`);
    } else if (patch.auth === 'api' && (merged.lockApi === true || patch.lockApi === true)) {
      problems.push('auth api is locked: this team runs on the Claude login only (turn the lock off first)');
    } else {
      merged.auth = patch.auth;
    }
  }

  if ('lockApi' in patch) {
    if (typeof patch.lockApi !== 'boolean') {
      problems.push(`lockApi must be true or false, not "${String(patch.lockApi)}"`);
    } else if (patch.lockApi === true) {
      merged.lockApi = true;
      merged.auth = 'subscription'; // switching the lock on stores the login
    } else {
      merged.lockApi = false;
    }
  }

  // unknown keys are refused (PUT) - the CLI never sends them
  for (const k of Object.keys(patch)) if (!['auth', 'lockApi', 'models'].includes(k)) problems.push(`unknown key "${k}"`);

  if (problems.length) return { problems, config: null };
  const finalCheck = validateConfig(merged);
  if (finalCheck.problems.length) return { problems: finalCheck.problems, config: null };
  return { problems: [], config: merged };
}

export function writeTeam(config: TeamFile): void {
  const file = teamFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // drop the absent keys, keep the object small and honest
  const out: TeamFile = {};
  if (config.auth !== undefined) out.auth = config.auth;
  if (config.lockApi !== undefined) out.lockApi = config.lockApi;
  if (config.models && Object.keys(config.models).length) out.models = config.models;
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
}

export function removeTeam(): void {
  fs.rmSync(teamFile(), { force: true });
}

// the shape the UI and `show --json` serve (never the file's path)
export function teamView(): { code: number; body: Record<string, unknown> } {
  const { problems, config } = readTeam();
  if (problems.length) return { code: 400, body: { error: 'the settings file is not valid', problems } };
  const view = {
    exists: config !== null,
    auth: config?.auth ?? 'api',
    lockApi: config?.lockApi === true,
    effectiveAuth: effectiveAuth(config),
    roles: Object.fromEntries(
      roleNames().map((role) => [role, { model: effectiveModel(role, config), default: rosterModel(role), budgetUsd: rosterBudget(role) }]),
    ),
    models: [...MODELS],
  };
  return { code: 200, body: view };
}

// ---------------------------------------------------------------- the command line
// (only when this file is executed directly; importing it - the UI, the arena -
// has no side effects)

const [cmd, ...rest] = process.argv.slice(2);
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};

export function cli(cmd: string, rest: string[]): number {
const print = () => {
  const { code, body } = teamView();
  if (code !== 200) fail((body as { error: string; problems: string[] }).problems.join('\n') || (body as { error: string }).error);
  const b = body as Record<string, any>;
  if (rest.includes('--json')) {
    console.log(JSON.stringify(b, null, 2));
    return;
  }
  console.log(`team settings${b.exists ? '' : ' (no file: the defaults)'}   auth=${b.auth}   effective=${b.effectiveAuth}   ${b.lockApi ? 'locked to the Claude login' : 'api allowed'}`);
  console.log('role                  model                 default    budget');
  for (const [role, r] of Object.entries(b.roles as Record<string, any>)) {
    console.log(`${role.padEnd(21)} ${String(r.model).padEnd(21)} ${String(r.default).padEnd(10)} $${r.budgetUsd}`);
  }
  console.log(`selectable models: ${(b.models as string[]).join(', ')}`);
};

if (cmd === 'show') {
  print();
} else if (cmd === 'set-model') {
  const [role, model] = rest;
  if (!role || !model) fail('usage: node scripts/team-config.ts set-model <role> <model>');
  const patch = { models: { [role]: model } };
  const { problems, config } = applyPatch(patch);
  if (problems.length || !config) fail(problems.join('\n'));
  writeTeam(config);
  print();
} else if (cmd === 'set-auth') {
  const [value] = rest;
  if (!value || !AUTHS.includes(value)) fail(`the auth mode must be api or subscription, not "${value ?? '(missing)'}"`);
  const { problems, config } = applyPatch({ auth: value });
  if (problems.length || !config) fail(problems.join('\n'));
  writeTeam(config);
  print();
} else if (cmd === 'lock-api') {
  const [value] = rest;
  if (value !== 'on' && value !== 'off') fail('usage: node scripts/team-config.ts lock-api <on|off>');
  const { problems, config } = applyPatch({ lockApi: value === 'on' });
  if (problems.length || !config) fail(problems.join('\n'));
  writeTeam(config);
  print();
} else if (cmd === 'reset') {
  removeTeam();
  print();
} else if (cmd === 'effective-auth') {
  const { problems, config } = readTeam();
  if (problems.length) fail(problems.join('\n'));
  console.log(effectiveAuth(config));
} else if (cmd === 'locked') {
  const { problems, config } = readTeam();
  if (problems.length) fail(problems.join('\n'));
  console.log(config?.lockApi === true ? 'true' : 'false');
} else {
  fail('usage: node scripts/team-config.ts show [--json] | set-model <role> <model> | set-auth <api|subscription> | lock-api <on|off> | reset | effective-auth | locked');
}
return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(cli(cmd!, rest));
}
