// Tests for the team skills: the repository sources, what init/refresh install
// into a workspace, and the built-in skills every role denies. No model, no
// running app; each test uses a private temp workspace removed afterwards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_SRC = path.join(ROOT, 'scripts', 'bench', 'skills');
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const SKILL_NAMES = ['test-environment', 'classify-failures', 'draft-ticket'];
const BUILT_INS = [
  'dataviz',
  'update-config',
  'keybindings-help',
  'code-review',
  'simplify',
  'ship-local',
  'steward',
  'fewer-permission-prompts',
  'loop',
  'schedule',
  'claude-api',
  'run',
  'plugin-authoring',
  'init',
  'security-review',
];

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const ws = (args: string[], qaWorkspace: string) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, QA_WORKSPACE: qaWorkspace, TEAM_CONFIG: '' },
    encoding: 'utf8',
    timeout: 120_000,
  });

// every file under a folder, as relative path -> bytes
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const next = path.join(abs, e.name);
      const key = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(next, key);
      else out[key] = fs.readFileSync(next, 'utf8');
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}

test('init and refresh install every skill into .claude/skills/, replacing an older copy whole', () => {
  const dir = path.join(tmp(), 'ws');
  const init = ws(['init', '--scenario', 'baseline-clean'], dir);
  assert.equal(init.status, 0, init.stdout + init.stderr);

  for (const name of SKILL_NAMES) {
    const dest = path.join(dir, '.claude', 'skills', name, 'SKILL.md');
    assert.ok(fs.existsSync(dest), `init must install .claude/skills/${name}/SKILL.md`);
    assert.deepEqual(
      snapshot(path.join(dir, '.claude', 'skills', name)),
      snapshot(path.join(SKILLS_SRC, name)),
      `${name} must be a copy of its source folder`,
    );
  }

  // an edited file and a stale extra file are replaced, not merged
  const dest = path.join(dir, '.claude', 'skills', 'test-environment');
  fs.writeFileSync(path.join(dest, 'SKILL.md'), 'stale copy\n');
  fs.writeFileSync(path.join(dest, 'OLD.md'), 'left over\n');
  const refresh = ws(['refresh', '--scenario', 'baseline-clean'], dir);
  assert.equal(refresh.status, 0, refresh.stdout + refresh.stderr);

  for (const name of SKILL_NAMES) {
    assert.deepEqual(
      snapshot(path.join(dir, '.claude', 'skills', name)),
      snapshot(path.join(SKILLS_SRC, name)),
      `refresh must restore ${name} whole`,
    );
  }
});

test('every skill source has a matching name, a description and a short body', () => {
  const folders = fs.readdirSync(SKILLS_SRC, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const name of SKILL_NAMES) assert.ok(folders.includes(name), `missing skill source ${name}`);

  for (const name of folders) {
    const file = path.join(SKILLS_SRC, name, 'SKILL.md');
    assert.ok(fs.existsSync(file), `${name}/SKILL.md is missing`);
    const text = fs.readFileSync(file, 'utf8');
    const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
    assert.ok(m, `${name}: SKILL.md needs YAML frontmatter and a body`);
    const [, front, body] = m;
    assert.match(front, new RegExp(`^name:\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm'), `${name}: frontmatter name must equal the folder`);
    const description = /^description:\s*(.+)$/m.exec(front)?.[1]?.trim() ?? '';
    assert.ok(description.length > 0, `${name}: frontmatter description is empty`);

    const lines = body.replace(/\n$/, '').split('\n').length;
    assert.ok(lines < 150, `${name}: body has ${lines} lines, must stay under 150`);
  }
});

test('no skill text leaks a registry id, the answer-key name, a scenario folder or the word registry', () => {
  const registry = fs.readFileSync(path.join(ROOT, 'bugs', 'registry.yaml'), 'utf8');
  const ids = [...registry.matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gm)].map((m) => m[1]);
  assert.ok(ids.length > 0, 'the registry must have ids for this test to be meaningful');

  const scenarios = fs
    .readdirSync(path.join(ROOT, 'scenarios'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  assert.ok(scenarios.length > 0, 'scenarios/ must have folders for this test to be meaningful');

  for (const name of fs.readdirSync(SKILLS_SRC, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
    const text = fs.readFileSync(path.join(SKILLS_SRC, name, 'SKILL.md'), 'utf8');
    for (const id of ids) assert.ok(!text.includes(id), `${name}: leaks the registry id ${id}`);
    assert.ok(!text.includes('expected.yaml'), `${name}: mentions the answer-key file`);
    assert.ok(!text.toLowerCase().includes('registry'), `${name}: mentions the registry`);
    // the team works in a project, not a bench: no scenario, arena or bench path, and no stack command it cannot run
    assert.ok(!/\bscenario/i.test(text), `${name}: mentions a scenario`);
    assert.ok(!/arena|scripts\/bench|control\//.test(text), `${name}: points into the bench`);
    for (const scenario of scenarios) assert.ok(!text.includes(scenario), `${name}: names the scenario folder ${scenario}`);
  }
});

test('every role settings file denies all fifteen built-in skills and keeps its other rules', () => {
  for (const role of ROLES) {
    const file = path.join(ROOT, 'docs', 'qa-team', 'settings', `${role}.json`);
    const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as { permissions: { allow: string[]; deny: string[] } };
    for (const skill of BUILT_INS) {
      assert.ok(settings.permissions.deny.includes(`Skill(${skill})`), `${role}: deny Skill(${skill})`);
    }
    // the old deny rules and the read/write rules are still there
    for (const rule of ['WebFetch', 'WebSearch', 'Read(./node_modules/**)', 'Read(./.env*)', 'Read(~/.ssh/**)']) {
      assert.ok(settings.permissions.deny.includes(rule), `${role}: keeps the deny rule ${rule}`);
    }
    assert.ok(settings.permissions.allow.length > 0, `${role}: the allow list must not be emptied`);
  }
});
