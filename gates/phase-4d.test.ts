// Gate for phase 4D: the demo plays on the new bench (recorded mode), the scorer finds the bundle, the owner's guide. OWNER-ONLY: do not edit.
// No simulator or browser is used here.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpdir, node, control } from './lib.ts';

const NAMES = ['baseline-clean', 'conflicting-specs', 'flaky-environment', 'injection-storm', 'missing-testids', 'noisy-tickets', 'payment-outage', 'sprint-boundary'];
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const ours = (d: string) => fs.readdirSync(d).filter((n) => n !== 'node-compile-cache');
const tracked = () => spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).stdout;

const CLASSIC_SHA = 'd0107cde93c3e065f63bf46bd5856f9da97798b4ff29efbc5a977081f337c939';
const VISUAL_SHA: Record<string, string> = {
  'scripts/build-visual.ts': '91c773b6c38a1d4a95b124d970fc7be2d6c857e3d2af97989768d35e4e89fc8a',
  'scripts/visual/template.html': 'c53157caa43180d911a4dbeb52e0c7f0b7eef75770e51a901d5970b5ca44f428',
};

type Env = Record<string, string>;
function sh(file: string, args: string[], env: Env = {}, timeout = 240000) {
  const r = spawnSync(file, args, { cwd: ROOT, env: { ...process.env, ANTHROPIC_API_KEY: '', ...env }, encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
const fresh = () => ({ MOCK_STATE_DIR: tmpdir('d4-state-'), BUNDLE_DIR: path.join(tmpdir('d4-bundle-'), 'b') });
const lines = (s: string) => s.split('\n');
const contract = (o: string, key: string) => lines(o).filter((l) => l.startsWith(key + ' ') || l === key);

type Card = { scenario: string; score: number; verdict: string };

function play(name: string, extra: string[] = [], env: Env = fresh()) {
  assert.equal(control(['scenario', 'apply', name], env).status, 0, `apply ${name}`);
  const r = sh('./scripts/demo.sh', extra, env);
  return { r, env };
}

test('the three scripts exist, are executable and parse', () => {
  for (const f of ['scripts/demo.sh', 'scripts/demo-classic.sh', 'scripts/demo-bench.sh', 'scripts/bench-all.sh']) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} is missing`);
    assert.ok(fs.statSync(path.join(ROOT, f)).mode & 0o100, `${f} must be executable (chmod +x)`);
    const r = spawnSync('bash', ['-n', f], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, `${f} has a syntax error:\n${r.stderr}`);
  }
});

test('the classic story is kept byte for byte, and the visual walkthrough is untouched', () => {
  assert.equal(sha(path.join(ROOT, 'scripts/demo-classic.sh')), CLASSIC_SHA, 'scripts/demo-classic.sh must be an exact copy of the old scripts/demo.sh');
  for (const [f, h] of Object.entries(VISUAL_SHA)) assert.equal(sha(path.join(ROOT, f)), h, `${f} must not be changed in this phase`);
});

test('dispatcher: nothing applied, or --classic, goes to the classic script; --agents is refused on the bench', () => {
  const none = sh('./scripts/demo.sh', ['--agents'], { MOCK_STATE_DIR: tmpdir('d4-state-') });
  assert.equal(none.status, 2, out(none));
  assert.match(out(none), /needs the claude CLI/, 'with no scenario applied the old script must run');

  const env = fresh();
  assert.equal(control(['scenario', 'apply', 'baseline-clean'], env).status, 0);
  const cl = sh('./scripts/demo.sh', ['--classic', '--agents'], env);
  assert.equal(cl.status, 2, out(cl));
  assert.match(out(cl), /needs the claude CLI/, '--classic must reach the old script and pass the other arguments on');

  const bench = sh('./scripts/demo.sh', ['--agents'], env);
  assert.equal(bench.status, 2, out(bench));
  assert.match(out(bench), /--classic/, 'the bench refuses --agents and points to --classic');
  assert.doesNotMatch(out(bench), /needs the claude CLI/);
});

test('bench: bad usage is exit 2 and says why', () => {
  const unknown = sh('./scripts/demo.sh', ['--scenario', 'no-such-scenario'], { MOCK_STATE_DIR: tmpdir('d4-state-'), BUNDLE_DIR: path.join(tmpdir('d4-bundle-'), 'b') });
  assert.equal(unknown.status, 2, out(unknown));
  const nokey = sh('./scripts/demo.sh', ['--scenario', 'mobile-clean'], { MOCK_STATE_DIR: tmpdir('d4-state-'), BUNDLE_DIR: path.join(tmpdir('d4-bundle-'), 'b') });
  assert.equal(nokey.status, 2, out(nokey));
  assert.match(out(nokey), /no answer key/);
  const direct = sh('./scripts/demo-bench.sh', [], { MOCK_STATE_DIR: tmpdir('d4-state-'), BUNDLE_DIR: path.join(tmpdir('d4-bundle-'), 'b') });
  assert.equal(direct.status, 2, 'no scenario applied: ' + out(direct));
});

test('bench: a folder that is not ours is never emptied; an old bundle is replaced', () => {
  const env = fresh();
  fs.mkdirSync(env.BUNDLE_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.BUNDLE_DIR, 'precious.txt'), 'keep me');
  const { r } = play('baseline-clean', [], env);
  assert.equal(r.status, 2, out(r));
  assert.equal(read(env.BUNDLE_DIR, 'precious.txt'), 'keep me');

  const env2 = fresh();
  assert.equal(control(['scenario', 'apply', 'baseline-clean'], env2).status, 0);
  assert.equal(sh('./scripts/demo.sh', [], env2).status, 0);
  fs.writeFileSync(path.join(env2.BUNDLE_DIR, 'stale.txt'), 'old');
  assert.equal(sh('./scripts/demo.sh', [], env2).status, 0);
  assert.ok(!fs.existsSync(path.join(env2.BUNDLE_DIR, 'stale.txt')), 'the second run must start from an empty bundle');
});

for (const name of NAMES) {
  test(`exit criterion: apply ${name}, ./scripts/demo.sh, score.ts --scenario ${name}`, () => {
    const before = tracked();
    const env = fresh();
    assert.equal(control(['scenario', 'apply', name], env).status, 0);
    const r = sh('./scripts/demo.sh', [], env);
    assert.equal(r.status, 0, `demo failed:\n${out(r).slice(-3000)}`);
    const o = r.stdout;

    assert.match(lines(o).find((l) => l.trim() !== '') ?? '', new RegExp(`^MODE bench scenario=${name}$`), 'the first line of output is the MODE line');
    assert.equal(lines(o).filter((l) => l.trim() !== '').pop(), 'Demo complete.');
    for (const key of ['MODE', 'SOURCES', 'EXPECTED', 'WATCH-DATA', 'BUNDLE', 'SCORECARD', 'DAMAGED']) assert.equal(contract(o, key).length, 1, `exactly one ${key} line, got:\n${contract(o, key).join('\n')}`);
    assert.ok(contract(o, 'SOURCES')[0] === 'SOURCES ok' && contract(o, 'EXPECTED')[0] === 'EXPECTED ok');
    assert.match(o, /recorded/i, 'recorded steps are labelled');

    // the card on disk and the line agree, and the perfect run is 100
    const card = JSON.parse(read(env.BUNDLE_DIR, 'scorecard.json')) as Card;
    assert.equal(card.scenario, name);
    assert.equal(card.score, 100);
    assert.equal(card.verdict, 'PASS');
    assert.equal(contract(o, 'SCORECARD')[0], `SCORECARD ${name} score=100 verdict=PASS`);
    assert.equal(contract(o, 'BUNDLE')[0], `BUNDLE ${env.BUNDLE_DIR}`);

    // the damaged run is worse, fails, and never touched the real bundle
    const m = contract(o, 'DAMAGED')[0].match(new RegExp(`^DAMAGED ${name} score=(\\d+) verdict=(PASS|FAIL)$`));
    assert.ok(m, `bad DAMAGED line: ${contract(o, 'DAMAGED')[0]}`);
    assert.ok(Number(m![1]) < 100, 'the damaged run must score below 100');
    assert.equal(m![2], 'FAIL');
    assert.ok(fs.existsSync(path.join(env.BUNDLE_DIR, 'watch.md')) && fs.existsSync(path.join(env.BUNDLE_DIR, 'tickets-to-file.json')), 'the real bundle keeps all its files');
    assert.ok(fs.readdirSync(path.join(env.BUNDLE_DIR, 'cases')).length >= 1);
    assert.match(read(env.BUNDLE_DIR, 'cases', fs.readdirSync(path.join(env.BUNDLE_DIR, 'cases'))[0]), /Source:/, 'the real bundle keeps its sources');

    // the Watcher line is computed from a real fetch, not made up
    const w = path.join(tmpdir('d4-w-'), 'w.json');
    const f = node(['scripts/fetch.ts', '--source', 'yaml', '--out', w], env);
    assert.equal(f.status, 0, out(f));
    const j = JSON.parse(read(w)) as { tickets: unknown[]; chat: { messages: unknown[] }[]; injectionSuspects: unknown[]; redaction: { hits: Record<string, number> } };
    const red = Object.values(j.redaction.hits).reduce((a, b) => a + b, 0);
    assert.equal(contract(o, 'WATCH-DATA')[0], `WATCH-DATA tickets=${j.tickets.length} messages=${j.chat.reduce((n, c) => n + c.messages.length, 0)} redactions=${red} flagged=${j.injectionSuspects.length}`);

    // the third command of the criterion: the scorer finds the bundle by itself
    const again = path.join(tmpdir('d4-card-'), 'c');
    const s = node(['scripts/score.ts', '--scenario', name, '--out', again], env);
    assert.equal(s.status, 0, out(s));
    assert.equal((JSON.parse(read(again, 'scorecard.json')) as Card).score, 100);

    assert.equal(tracked(), before, 'the bench story must not change any file of the repository');
  });
}

test('--quiet shows the contract lines and no step headings; --scenario applies by itself', () => {
  const env = fresh(); // nothing applied yet
  const r = sh('./scripts/demo.sh', ['--scenario', 'noisy-tickets', '--quiet'], env);
  assert.equal(r.status, 0, out(r).slice(-2000));
  assert.ok(!lines(r.stdout).some((l) => l.startsWith('==')), 'quiet output has no step headings');
  assert.equal(contract(r.stdout, 'SCORECARD')[0], 'SCORECARD noisy-tickets score=100 verdict=PASS');
  assert.equal(JSON.parse(control(['scenario', 'status'], env).stdout).scenario, 'noisy-tickets');
});

test('the scorer: BUNDLE_DIR, the results/bundle default, and the old rules', () => {
  const { env } = play('payment-outage');
  const ok = node(['scripts/score.ts', '--scenario', 'payment-outage', '--out', tmpdir('d4-card-')], { BUNDLE_DIR: env.BUNDLE_DIR });
  assert.equal(ok.status, 0, out(ok));
  const missing = node(['scripts/score.ts', '--scenario', 'payment-outage', '--out', tmpdir('d4-card-')], { BUNDLE_DIR: path.join(tmpdir('d4-none-'), 'nope') });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /bundle/i);
  const explicit = node(['scripts/score.ts', '--scenario', 'payment-outage', '--bundle', env.BUNDLE_DIR, '--out', tmpdir('d4-card-')], { BUNDLE_DIR: path.join(tmpdir('d4-none-'), 'nope') });
  assert.equal(explicit.status, 0, 'an explicit --bundle wins over BUNDLE_DIR: ' + out(explicit));
  const nothing = node(['scripts/score.ts'], {});
  assert.equal(nothing.status, 2, 'no arguments is still a usage error');
});

test('nothing is left in the temp folder (success, bad usage, bench-all)', () => {
  const t = tmpdir('d4-tmp-');
  const env = { ...fresh(), TMPDIR: t };
  assert.equal(control(['scenario', 'apply', 'injection-storm'], env).status, 0);
  assert.equal(sh('./scripts/demo.sh', [], env).status, 0);
  assert.deepEqual(ours(t), [], 'demo-bench.sh left something in TMPDIR after a normal run');
  assert.equal(sh('./scripts/demo.sh', ['--scenario', 'mobile-clean'], env).status, 2);
  assert.deepEqual(ours(t), [], 'demo-bench.sh left something in TMPDIR after a refused run');
  const all = sh('./scripts/bench-all.sh', [], { MOCK_STATE_DIR: tmpdir('d4-state-'), TMPDIR: t });
  assert.equal(all.status, 0, out(all).slice(-2000));
  assert.deepEqual(ours(t), [], 'bench-all.sh left something in TMPDIR');
});

test('bench-all.sh: one line per scenario, the owner\'s state and results are untouched', () => {
  const stateDir = tmpdir('d4-owner-');
  assert.equal(control(['scenario', 'apply', 'sprint-boundary'], { MOCK_STATE_DIR: stateDir }).status, 0);
  const stateBefore = read(stateDir, 'state.json');
  const resultsBefore = fs.existsSync(path.join(ROOT, 'results/bundle')) ? fs.readdirSync(path.join(ROOT, 'results/bundle')).join(',') : '(none)';
  const r = sh('./scripts/bench-all.sh', [], { MOCK_STATE_DIR: stateDir });
  assert.equal(r.status, 0, out(r).slice(-2000));
  const all = [...NAMES, ...['change-rename-chat', 'change-rename-ticket', 'ticket-ready-for-test', 'testid-request', 'security-order-access'].filter((n) => fs.existsSync(path.join(ROOT, 'scenarios', n, 'expected.yaml')))]; // phases 7D-1 and 7D-3 add the change scenarios
  for (const n of all) assert.equal(lines(r.stdout).filter((l) => l.startsWith(n) || l.trimStart().startsWith(n)).length, 1, `one line for ${n}:\n${r.stdout}`);
  assert.equal(lines(r.stdout).filter((l) => l.trim() !== '').pop(), `BENCH: all ${all.length} perfect runs scored 100`);
  assert.equal(read(stateDir, 'state.json'), stateBefore, 'bench-all must not change the applied scenario');
  const resultsAfter = fs.existsSync(path.join(ROOT, 'results/bundle')) ? fs.readdirSync(path.join(ROOT, 'results/bundle')).join(',') : '(none)';
  assert.equal(resultsAfter, resultsBefore, 'bench-all must not touch results/bundle');
});

test('the classic story still runs end to end with --classic', () => {
  const env = fresh();
  assert.equal(control(['scenario', 'apply', 'baseline-clean'], env).status, 0);
  const r = sh('./scripts/demo.sh', ['--classic'], env, 420000);
  assert.equal(r.status, 0, `classic demo failed:\n${out(r).slice(-2500)}`);
  assert.match(r.stdout, /PHASE 6 - Watcher/);
  assert.match(r.stdout, /Demo complete\./);
  assert.ok(contract(r.stdout, 'MODE').length === 0, 'the classic story prints no bench lines');
});

test('docs: the guide, the README section and the decisions', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const h of ['## What this is', '## Run a scenario', '## Edit the tracker, chat and designs by hand', '## Read the scorecard', '## Real agents and recorded mode', '## Clean up'])
    assert.ok(guide.includes(h + '\n'), `the guide needs the heading "${h}"`);
  for (const w of ['control scenario apply', 'scenario status', 'scenario reset', 'clock set', 'clock advance', 'fetch.ts --source yaml', 'demo.sh --classic', 'score.ts --scenario', 'bench-all.sh', 'hygiene.sh', 'mock-tools/tracker', 'mock-tools/chat', 'mock-tools/designs', 'mock-tools/docs', 'scenarios/<name>/'])
    assert.ok(guide.includes(w), `the guide must mention ${w}`);
  assert.match(guide, /recorded/i);
  for (const p of new Set(guide.match(/\b(?:scripts|control|runner)\/[\w./-]+\.(?:ts|sh|mjs)\b/g) ?? [])) assert.ok(fs.existsSync(path.join(ROOT, p)), `the guide names ${p}, which does not exist`);
  for (const p of new Set(guide.match(/\bmock-tools\/[a-z]+(?=[\s/`.,)]|$)/g) ?? [])) assert.ok(fs.existsSync(path.join(ROOT, p)), `the guide names ${p}, which does not exist`);
  const readme = read(ROOT, 'README.md');
  assert.match(readme, /The test bench/);
  assert.ok(readme.includes('docs/mock-project-guide.md'), 'README must link to the guide');
  assert.match(read(ROOT, 'docs/mock-project-decisions.md'), /^#+ .*Phase 4D/m);
  // every scenario the guide names is real
  for (const m of guide.matchAll(/apply ([a-z][a-z-]+)/g)) if (m[1] !== 'name') assert.ok(NAMES.includes(m[1]) || fs.existsSync(path.join(ROOT, 'scenarios', m[1])), `the guide applies an unknown scenario: ${m[1]}`);
});

test('the answer keys are still valid and the privacy check passes', () => {
  const r = control(['expected', 'check', '--all']);
  assert.equal(r.status, 0, out(r));
  for (const n of NAMES) assert.ok(YAML.parse(read(ROOT, 'scenarios', n, 'expected.yaml')).scenario === n);
  const p = spawnSync('./scripts/privacy-check.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout + p.stderr);
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
