// Gate for phase 0: scaffolding and decisions. OWNER-ONLY: do not edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, node } from './lib.ts';
import { spawnSync } from 'node:child_process';

const exists = (p: string) => fs.existsSync(path.join(ROOT, p));

test('the monorepo layout exists', () => {
  for (const d of ['be', 'web', 'mobile', 'integrations/payment', 'integrations/sellers', 'integrations/shipping', 'mock-tools/tracker', 'mock-tools/designs', 'mock-tools/chat', 'mock-tools/docs', 'scenarios', 'bugs', 'control'])
    assert.ok(exists(d) && fs.statSync(path.join(ROOT, d)).isDirectory(), `missing directory ${d}`);
});

test('every new directory has a README.md saying what belongs there', () => {
  for (const d of ['be', 'web', 'mobile', 'integrations', 'mock-tools', 'scenarios', 'bugs', 'control']) {
    const f = path.join(ROOT, d, 'README.md');
    assert.ok(fs.existsSync(f), `missing ${d}/README.md`);
    assert.ok(fs.readFileSync(f, 'utf8').trim().length >= 80, `${d}/README.md is too short to be useful`);
  }
});

test('docs/mock-project-decisions.md records the decisions', () => {
  assert.ok(exists('docs/mock-project-decisions.md'), 'missing docs/mock-project-decisions.md');
  const t = fs.readFileSync(path.join(ROOT, 'docs/mock-project-decisions.md'), 'utf8');
  for (const topic of ['Runtime', 'Backend', 'API spec', 'Web stack', 'Web e2e', 'Mobile', 'Failure switches', 'Seeded bug switches', 'Tracker', 'Ticket types', 'Statuses', 'Sprint', 'Designs', 'Chat', 'Daily analysis', 'Environments', 'YAML'])
    assert.ok(t.includes(topic), `decisions file does not mention "${topic}"`);
  assert.ok(/yaml/i.test(t) && /dependenc/i.test(t), 'the decisions file must explain the one new dependency (a YAML parser)');
});

test('the YAML parser dependency is declared and installed', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies?.yaml, 'package.json must list "yaml" under dependencies');
  assert.ok(exists('node_modules/yaml'), 'run npm install at the repository root');
});

test('the existing demo still works: unit tests', () => {
  const r = spawnSync('npm', ['test', '--silent'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  assert.equal(r.status, 0, `npm test failed:\n${r.stdout}\n${r.stderr}`);
});

test('the existing demo still works: ./scripts/demo.sh', () => {
  const r = spawnSync('./scripts/demo.sh', [], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, `demo.sh failed:\n${(r.stdout + r.stderr).slice(-2000)}`);
});

test('the privacy check passes', () => {
  const r = spawnSync('./scripts/privacy-check.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
