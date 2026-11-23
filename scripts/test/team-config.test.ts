// Tests for scripts/team-config.ts (phase 6D): the settings file rules and the
// lock invariant, at the command-line level. Every refusal is exit 2 and
// leaves the file unchanged; a missing file means the defaults. Temp folders
// are removed by the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'team-config-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const cli = (args: string[], file: string) =>
  spawnSync('node', ['scripts/team-config.ts', ...args], { cwd: ROOT, env: { ...process.env, TEAM_CONFIG: file }, encoding: 'utf8', timeout: 30_000 });

test('a missing file means the defaults, and every command of the CLI works', () => {
  const file = path.join(tmp(), 'team.json');
  const show = cli(['show', '--json'], file);
  assert.equal(show.status, 0, show.stderr);
  const j = JSON.parse(show.stdout);
  assert.deepEqual(Object.keys(j).sort(), ['auth', 'effectiveAuth', 'exists', 'lockApi', 'models', 'roles']);
  assert.equal(j.exists, false);
  assert.equal(j.auth, 'api');
  assert.equal(j.lockApi, false);
  assert.equal(j.effectiveAuth, 'api');
  assert.equal(Object.keys(j.roles).length, 5);
  assert.equal(j.roles['qa-lead'].model, 'opus'); // the roster default
  assert.equal(j.roles['qa-lead'].default, 'opus');
  assert.deepEqual(j.models, ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.equal(cli(['effective-auth'], file).stdout.trim(), 'api');
  assert.equal(cli(['locked'], file).stdout.trim(), 'false');
  assert.equal(cli(['show'], file).status, 0);
});

test('set-model, set-auth and lock-api write a valid file; bad input is refused and changes nothing', () => {
  const file = path.join(tmp(), 'team.json');
  assert.equal(cli(['set-model', 'qa-lead', 'haiku'], file).status, 0);
  assert.equal(cli(['set-model', 'watcher', 'claude-haiku-5-5[ab1]'], file).status, 0, 'a full claude- id is valid');
  assert.equal(cli(['set-auth', 'subscription'], file).status, 0);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(j, { auth: 'subscription', models: { 'qa-lead': 'haiku', watcher: 'claude-haiku-5-5[ab1]' } });

  // bad role, bad model, bad auth, bad value: exit 2, file unchanged
  const before = fs.readFileSync(file, 'utf8');
  for (const args of [
    ['set-model', 'no-such', 'haiku'],
    ['set-model', 'qa-lead', 'bogus'],
    ['set-model', 'qa-lead'],
    ['set-auth', 'bogus'],
    ['lock-api', 'maybe'],
    ['no-such-command'],
  ]) {
    const r = cli(args, file);
    assert.equal(r.status, 2, `${args.join(' ')} must be refused`);
    assert.ok(r.stderr.length > 0, `${args.join(' ')} must say why`);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'no refusal may change the file');
});

test('the lock invariant: on stores the login, api while locked is refused, a broken or lying file is refused', () => {
  const file = path.join(tmp(), 'team.json');

  // switching the lock on stores auth subscription
  assert.equal(cli(['set-auth', 'api'], file).status, 0);
  assert.equal(cli(['lock-api', 'on'], file).status, 0);
  let j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(j.lockApi, true);
  assert.equal(j.auth, 'subscription');
  assert.equal(cli(['effective-auth'], file).stdout.trim(), 'subscription');
  assert.equal(cli(['locked'], file).stdout.trim(), 'true');

  // asking for api while locked: refused, nothing changed
  const before = fs.readFileSync(file, 'utf8');
  const r = cli(['set-auth', 'api'], file);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /locked/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  // turning the lock off clears only the lock; the owner may then choose api
  assert.equal(cli(['lock-api', 'off'], file).status, 0);
  assert.equal(cli(['set-auth', 'api'], file).status, 0);
  j = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(j.lockApi, false);
  assert.equal(j.auth, 'api');

  // a hand-edited file that breaks the invariant is refused when read, not fixed
  fs.writeFileSync(file, '{"lockApi":true,"auth":"api"}');
  assert.equal(cli(['effective-auth'], file).status, 2);
  assert.match(cli(['effective-auth'], file).stderr, /lockApi true together with auth "api"/);
  assert.equal(cli(['show'], file).status, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"lockApi":true,"auth":"api"}', 'never silently fixed');

  // an unreadable file is refused as well
  fs.writeFileSync(file, '{"broken');
  assert.equal(cli(['locked'], file).status, 2);

  // reset removes the file (idempotent), an unknown key is refused
  fs.writeFileSync(file, '{"auth":"subscription"}');
  assert.equal(cli(['reset'], file).status, 0);
  assert.ok(!fs.existsSync(file));
  assert.equal(cli(['reset'], file).status, 0, 'a second reset is fine');
  fs.writeFileSync(file, '{"nope":1}');
  assert.equal(cli(['show'], file).status, 2);
  assert.match(cli(['show'], file).stderr, /unknown key "nope"/);
});
