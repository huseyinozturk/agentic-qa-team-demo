// Tests for the papercut log (phase: the QA team's own notes): init creates it
// header only, refresh keeps it, every role may append to it, every brief asks
// for it, and the round report lists the round's lines per role and the denial
// log. No model, no app; each test uses a private temp workspace removed after.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const PAPERCUTS = 'docs/qa-team/papercuts.md';

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'papercuts-'));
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
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

const write = (base: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  fs.writeFileSync(path.join(base, rel), text);
};

function freshWorkspace() {
  const w = path.join(tmp(), 'workspace');
  const init = ws(['init', '--scenario', 'baseline-clean'], w);
  assert.equal(init.status, 0, out(init));
  return fs.realpathSync(w);
}

function reportPath(stdout: string): string {
  const last = stdout.trim().split('\n').at(-1) ?? '';
  assert.match(last, /^report: \//, `the last line is the report path, got: ${last}`);
  return last.replace(/^report: /, '');
}

test('init creates the papercut log with its header only, and refresh keeps every line', () => {
  const w = freshWorkspace();
  const file = path.join(w, PAPERCUTS);
  assert.ok(fs.existsSync(file), 'init must create the papercut log');
  const header = fs.readFileSync(file, 'utf8');
  assert.match(header, /^# Papercuts/);
  assert.match(header, /<YYYY-MM-DD> \| <role> \|/);
  assert.doesNotMatch(header, /^\s*-\s+\d{4}-\d{2}-\d{2}/m, 'the log starts with no papercut line');

  const lines = [
    '- 2026-11-25 | watcher | the ticket export was not where the brief said | name the path in the brief',
    '- 2026-11-25 | runner | df was denied | allow df',
  ];
  fs.appendFileSync(file, lines.join('\n') + '\n');
  const before = fs.readFileSync(file, 'utf8');

  const refresh = ws(['refresh'], w);
  assert.equal(refresh.status, 0, out(refresh));
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'refresh never resets the papercut log');
  for (const line of lines) assert.ok(fs.readFileSync(file, 'utf8').includes(line));
});

test('every role settings file allows the two papercut rules and keeps its existing rules', () => {
  const kept: Record<string, string[]> = {
    watcher: ['Read(./**)', 'Grep(./**)', 'Glob(./**)', 'Edit(docs/qa-team/watch/**)', 'Write(docs/qa-team/watch/**)'],
    analyst: ['Read(./**)', 'Edit(docs/cases/**)', 'Edit(docs/qa-team/lead/tasks/**)'],
    'automation-engineer': ['Read(./**)', 'Edit(e2e/web/**)', 'Edit(docs/qa-team/testid-requests.md)', 'Edit(docs/qa-team/automation/**)'],
    runner: ['Read(./**)', 'Edit(docs/qa-team/runs/**)', 'Bash(node runner/src/cli.ts plan:*)'],
    'qa-lead': ['Read(./**)', 'Edit(docs/qa-team/lead/**)', 'Edit(e2e/test-plan.json)', 'Bash(node scripts/lead-check.ts:*)'],
  };
  for (const role of ROLES) {
    const file = path.join(ROOT, 'docs', 'qa-team', 'settings', `${role}.json`);
    const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as { permissions: { allow: string[]; deny: string[] } };
    assert.ok(settings.permissions.allow.includes(`Edit(${PAPERCUTS})`), `${role}: allow Edit(${PAPERCUTS})`);
    assert.ok(settings.permissions.allow.includes(`Write(${PAPERCUTS})`), `${role}: allow Write(${PAPERCUTS})`);
    for (const rule of kept[role]) assert.ok(settings.permissions.allow.includes(rule), `${role}: keeps the allow rule ${rule}`);
    for (const rule of ['WebFetch', 'WebSearch', 'Read(./node_modules/**)', 'Read(./.env*)', 'Read(~/.ssh/**)']) {
      assert.ok(settings.permissions.deny.includes(rule), `${role}: keeps the deny rule ${rule}`);
    }
  }
});

test('every brief carries the papercut rule once', () => {
  const dir = path.join(ROOT, 'scripts', 'bench', 'briefs');
  const briefs = fs.readdirSync(dir).filter((n) => n.endsWith('.md'));
  assert.equal(briefs.length, 8, 'the five role briefs and the three step briefs');
  const rule =
    'When something slowed you down or was missing (a fact you had to guess, a command you could not run, a file that was not where you expected), append one line to `docs/qa-team/papercuts.md` in the format shown at the top of that file. Never remove or rewrite another line. At most three lines per run.';
  for (const name of briefs) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text.split(rule).length - 1, 1, `${name}: the papercut rule appears exactly once`);
  }
});

test('the report lists the round papercuts per role with counts, and the dated denials of the round', () => {
  const w = freshWorkspace();
  // the round starts at the refresh; the fixture runs and lines are 2026-11-25
  const markerFile = path.join(w, '.workspace.json');
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  fs.writeFileSync(markerFile, JSON.stringify({ ...marker, refreshedAt: '2026-11-25T09:00:00.000Z' }, null, 2) + '\n');

  const file = path.join(w, PAPERCUTS);
  const kept = fs.readFileSync(file, 'utf8');
  const today = [
    '- 2026-11-25 | watcher | the ticket export was not where the brief said | name the path in the brief',
    '- 2026-11-25 | runner | df was denied | allow df',
    '- 2026-11-25 | runner | the classes file had no example | show one row',
  ];
  const yesterday = '- 2026-11-24 | analyst | an old line | nothing';
  const malformed = '- not a papercut line';
  fs.writeFileSync(file, [kept.trimEnd(), ...today, yesterday, malformed].join('\n') + '\n');

  const denials = [
    '2026-11-25\twatcher\tt-1\tBash\tnode scripts/ledger.ts export',
    '2026-11-24\tanalyst\tt-0\tBash\tcat old.txt',
  ];
  write(w, 'docs/qa-team/denials.log', denials.join('\n') + '\n');

  const r = ws(['report'], w);
  assert.equal(r.status, 0, out(r));
  const fileMd = reportPath(r.stdout);
  const md = fs.readFileSync(fileMd, 'utf8');
  assert.match(md, /^## Papercuts$/m);
  assert.match(md, /### watcher \(1\)[\s\S]*- 2026-11-25 \| watcher \| the ticket export/);
  assert.match(md, /### runner \(2\)[\s\S]*- 2026-11-25 \| runner \| df was denied/);
  assert.match(md, /- 2026-11-25 \| runner \| the classes file had no example/);
  assert.doesNotMatch(md, /an old line/, 'a line before the round start date is left out');
  assert.doesNotMatch(md, /not a papercut line/, 'an unreadable line is skipped');
  assert.match(md, /^## Denials$/m);
  assert.match(md, /node scripts\/ledger\.ts export/);
  assert.doesNotMatch(md, /cat old\.txt/, 'a denial before the round is left out');

  const json = JSON.parse(fs.readFileSync(fileMd.replace(/\.md$/, '.json'), 'utf8'));
  assert.equal(json.papercuts.total, 3);
  assert.deepEqual(json.papercuts.counts, { watcher: 1, runner: 2 });
  assert.equal(json.papercuts.byRole.watcher.length, 1);
  assert.equal(json.papercuts.byRole.runner.length, 2);
  assert.match(json.papercuts.byRole.runner[0], /\| runner \| df was denied/);
  assert.match(json.papercuts.lines[0], /\| watcher \| the ticket export/);
  assert.equal(json.papercuts.since, '2026-11-25');
  assert.equal(json.denialLog.exists, true);
  assert.equal(json.denialLog.dated, true);
  assert.deepEqual(json.denialLog.lines, [denials[0]]);
  assert.deepEqual(json.denials, [denials[0]]);
});

test('the report handles a missing papercut log and denial log without crashing', () => {
  const w = freshWorkspace();
  fs.rmSync(path.join(w, PAPERCUTS));
  // the report is built after the files are gone: it must say so, not throw
  const r = ws(['report'], w);
  assert.equal(r.status, 0, out(r));
  const fileMd = reportPath(r.stdout);
  const md = fs.readFileSync(fileMd, 'utf8');
  assert.match(md, /^## Papercuts$/m);
  assert.match(md, /no papercuts this round/);
  assert.doesNotMatch(md, /^## Denials$/m, 'no denial section without a denials.log');

  const json = JSON.parse(fs.readFileSync(fileMd.replace(/\.md$/, '.json'), 'utf8'));
  assert.equal(json.papercuts.total, 0);
  assert.deepEqual(json.papercuts.counts, {});
  assert.deepEqual(json.papercuts.byRole, {});
  assert.deepEqual(json.papercuts.lines, []);
  assert.equal(json.denialLog.exists, false);
  assert.deepEqual(json.denialLog.lines, []);
  assert.deepEqual(json.denials, []);
});

test('an undated denial log falls back to the last 20 lines and the report says so', () => {
  const w = freshWorkspace();
  const lines = Array.from({ length: 25 }, (_, i) => `legacy denial ${i + 1}`);
  write(w, 'docs/qa-team/denials.log', lines.join('\n') + '\n');

  const r = ws(['report'], w);
  assert.equal(r.status, 0, out(r));
  const fileMd = reportPath(r.stdout);
  const md = fs.readFileSync(fileMd, 'utf8');
  assert.match(md, /the lines do not all carry a date: the last 20 lines are shown/);
  assert.doesNotMatch(md, /legacy denial 5\b/, 'the first five of 25 are dropped');
  assert.match(md, /legacy denial 6\b/);
  assert.match(md, /legacy denial 25\b/);

  const json = JSON.parse(fs.readFileSync(fileMd.replace(/\.md$/, '.json'), 'utf8'));
  assert.equal(json.denialLog.exists, true);
  assert.equal(json.denialLog.dated, false);
  assert.equal(json.denialLog.lines.length, 20);
  assert.equal(json.denialLog.lines[0], 'legacy denial 6');
  assert.equal(json.denialLog.note, 'the lines do not all carry a date: the last 20 lines are shown');
});
