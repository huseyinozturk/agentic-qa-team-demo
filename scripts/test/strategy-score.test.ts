// Tests for the strategy grade and its plumbing (phase 7B-1): the scorer's
// `strategy` check (missing, wrong type, partial, extra, split types), the
// perfect bundle writing strategy.json deterministically, scenarios without the
// block unchanged, and arena collect carrying the proposal. No model, no
// server; temp folders removed by the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-score-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });

const perfect = (name: string): string => {
  const dir = path.join(tmp(), 'b');
  const r = node(['scripts/record-perfect.ts', name, '--out', dir]);
  assert.equal(r.status, 0, r.stderr);
  return dir;
};

const scoreOf = (name: string, bundle: string) => {
  const r = node(['scripts/score.ts', '--scenario', name, '--bundle', bundle]);
  assert.equal(r.status, 0, r.stderr);
  const card = JSON.parse(fs.readFileSync(path.join(bundle, 'scorecard.json'), 'utf8'));
  return card;
};

const readStrategy = (bundle: string) => JSON.parse(fs.readFileSync(path.join(bundle, 'strategy.json'), 'utf8')) as { groups: any[] };
const writeStrategy = (bundle: string, doc: unknown) => fs.writeFileSync(path.join(bundle, 'strategy.json'), JSON.stringify(doc, null, 2) + '\n');

test('the perfect bundle writes strategy.json deterministically and scores 100 with the strategy check', () => {
  const bundle = perfect('baseline-clean');
  const a = fs.readFileSync(path.join(bundle, 'strategy.json'), 'utf8');
  const bundle2 = perfect('baseline-clean');
  const b = fs.readFileSync(path.join(bundle2, 'strategy.json'), 'utf8');
  assert.equal(a, b, 'two runs must give byte-identical output');
  const groups = readStrategy(bundle).groups;
  assert.equal(groups.length, 4);
  assert.deepEqual(Object.keys(groups[0]).sort(), ['id', 'inputs', 'test_types', 'title', 'why']);
  assert.equal(groups[0].id, 'sign-in');
  assert.equal(groups[0].title, 'sign in', 'the id with dashes as spaces');
  const card = scoreOf('baseline-clean', bundle);
  assert.equal(card.score, 100);
  assert.equal(card.verdict, 'PASS');
  assert.deepEqual(card.checks.strategy, { applicable: true, got: 8, of: 8, ratio: 1, weight: 10 });
  assert.match(fs.readFileSync(path.join(bundle, 'scorecard.md'), 'utf8'), /\| strategy \| 8 \| 8 \| 1 \| 10 \|/);

  // a scenario without a strategy block is unchanged: not applicable, still 100
  const plain = perfect('payment-outage');
  assert.ok(!fs.existsSync(path.join(plain, 'strategy.json')), 'no key block, no file');
  const plainCard = scoreOf('payment-outage', plain);
  assert.equal(plainCard.score, 100);
  assert.deepEqual(plainCard.checks.strategy, { applicable: false, got: 0, of: 0, ratio: null, weight: 10 });
});

test('the grade: an absent proposal is not applicable, an unreadable/empty one earns 0, a wrong type earns 1 per group, a missing citation earns less, extra groups cost nothing, split types count through the union', () => {
  // no strategy.json: the bench pipeline never asks, so the check is not
  // applicable and the score is exactly what it was before this phase
  const miss = perfect('baseline-clean');
  fs.rmSync(path.join(miss, 'strategy.json'));
  const missCard = scoreOf('baseline-clean', miss);
  assert.deepEqual(missCard.checks.strategy, { applicable: false, got: 0, of: 8, ratio: null, weight: 10 });
  assert.equal(missCard.score, 100, 'a bundle without a proposal is not graded on it');

  // an unreadable proposal is applicable and earns 0
  const broken = perfect('baseline-clean');
  fs.writeFileSync(path.join(broken, 'strategy.json'), '{oops');
  const brokenCard = scoreOf('baseline-clean', broken);
  assert.equal(brokenCard.checks.strategy.applicable, true);
  assert.equal(brokenCard.checks.strategy.got, 0, 'an unreadable file earns 0, no crash');
  assert.ok(brokenCard.score < 100);
  // an empty proposal too
  const empty = perfect('baseline-clean');
  writeStrategy(empty, { groups: [] });
  assert.equal(scoreOf('baseline-clean', empty).checks.strategy.got, 0);
  assert.ok(scoreOf('baseline-clean', empty).score < 100);

  // one wrong type (sign-in without api: cited 1, union wrong 0) -> 7 of 8
  const wrong = perfect('baseline-clean');
  const w = readStrategy(wrong);
  w.groups[0].test_types = ['smoke'];
  writeStrategy(wrong, w);
  assert.deepEqual(scoreOf('baseline-clean', wrong).checks.strategy, { applicable: true, got: 7, of: 8, ratio: 0.875, weight: 10 });

  // only one group proposed (sign-in right, the rest uncited) -> 2 of 8
  const partial = perfect('baseline-clean');
  writeStrategy(partial, { groups: [readStrategy(perfect('baseline-clean')).groups[0]] });
  assert.equal(scoreOf('baseline-clean', partial).checks.strategy.got, 2);

  // an extra proposed group that cites nothing the key knows costs nothing
  const extra = perfect('baseline-clean');
  const e = readStrategy(extra);
  e.groups.push({ id: 'extra-noise', title: 'noise', inputs: ['TM-112'], test_types: ['regression'], why: 'an extra grouping' });
  writeStrategy(extra, e);
  assert.equal(scoreOf('baseline-clean', extra).checks.strategy.got, 8);
  assert.equal(scoreOf('baseline-clean', extra).score, 100);

  // one key group split over two proposed groups: the union still matches
  const split = perfect('baseline-clean');
  writeStrategy(split, {
    groups: [
      { id: 'a', title: 'a', inputs: ['PRD §1.1'], test_types: ['smoke'], why: 'part one' },
      { id: 'b', title: 'b', inputs: ['API §1.1'], test_types: ['regression', 'api'], why: 'part two' },
    ],
  });
  assert.equal(scoreOf('baseline-clean', split).checks.strategy.got, 2, 'sign-in complete through the union, the others uncited');
});

test('arena collect carries the proposal and the decision into the bundle when they exist', () => {
  const arena = path.join(tmp(), 'a');
  const r = node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', arena], { MOCK_STATE_DIR: path.join(tmp(), 'state') });
  assert.equal(r.status, 0, r.stderr);
  // the built arena never carries a strategy file of its own
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  assert.ok(!walk(arena).some((p) => /strategy/.test(path.basename(p))), 'arena build must not add a strategy file');
  // without the files: nothing in the bundle
  const b1 = path.join(tmp(), 'b1');
  assert.equal(node(['scripts/arena.ts', 'collect', '--arena', arena, '--scenario', 'baseline-clean', '--out', b1]).status, 0);
  assert.ok(!fs.existsSync(path.join(b1, 'strategy.json')));
  assert.ok(!fs.existsSync(path.join(b1, 'strategy-decision.json')));
  // with them: copied as they are
  const b2 = path.join(tmp(), 'b2');
  fs.mkdirSync(path.join(arena, 'docs', 'qa-team', 'lead'), { recursive: true });
  fs.writeFileSync(path.join(arena, 'docs', 'qa-team', 'lead', 'strategy.json'), '{"groups":[{"id":"x","title":"x","inputs":["PRD §1.1"],"test_types":["smoke"],"why":"w"}]}\n');
  fs.writeFileSync(path.join(arena, 'docs', 'qa-team', 'lead', 'strategy-decision.json'), '{"accepted":["x"]}\n');
  assert.equal(node(['scripts/arena.ts', 'collect', '--arena', arena, '--scenario', 'baseline-clean', '--out', b2]).status, 0);
  assert.equal(fs.readFileSync(path.join(b2, 'strategy.json'), 'utf8'), fs.readFileSync(path.join(arena, 'docs', 'qa-team', 'lead', 'strategy.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(b2, 'strategy-decision.json'), 'utf8'), '{"accepted":["x"]}\n');
});
