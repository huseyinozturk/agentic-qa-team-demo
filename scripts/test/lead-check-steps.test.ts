// lead-check in a workspace: the bench steps are checked on the files they
// wrote, whatever status their task has. Also: the inputs fingerprint, the
// refusal of a stale base by team-round.sh, and the workspace report command.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inputsFingerprint } from '../inputs-fingerprint.ts';
import { caseCoverage, coverageLine } from '../../runner/src/coverage.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-03-16';
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-check-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const put = (w: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(w, rel)), { recursive: true });
  fs.writeFileSync(path.join(w, rel), text);
};
function workspace(scenario = 'testid-request'): string {
  const w = path.join(tmp(), 'ws');
  const r = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', scenario], {
    cwd: ROOT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, QA_WORKSPACE: w, TEAM_CONFIG: '' },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return w;
}
// the verdict of one step and its reasons
function verdict(w: string, step: string): { word: string; text: string } {
  const r = spawnSync('node', ['scripts/lead-check.ts'], { cwd: w, encoding: 'utf8', timeout: 120_000, env: { ...process.env, TEAM_CONFIG: '' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stdout.split('\n');
  const i = lines.findIndex((l) => new RegExp(`^\\w+\\s+${DATE}-bench-${step}\\s`).test(l));
  assert.ok(i >= 0, `${step} is listed:\n${r.stdout}`);
  let end = i + 1;
  while (end < lines.length && /^\s+- /.test(lines[end])) end++;
  return { word: lines[i].split(/\s+/)[0], text: lines.slice(i + 1, end).join('\n') };
}
const run = (caseId: string, ok: boolean, suite: string, batchId: string, mode = 'live') =>
  JSON.stringify({ runId: `${batchId.slice(0, 16)}_${caseId}_web-chromium`, batchId, startedAt: '2026-03-16T08:00:00.000Z', suite, caseId, flow: 'x', platform: 'web-chromium', surface: 'web', ok, durationMs: 10, failureClass: ok ? null : 'app', error: null, mode, env: 'local' }) + '\n';

test('lead-check: the watcher must name every changed ticket', () => {
  const w = workspace();
  const file = `docs/qa-team/watch/${DATE}.md`;
  assert.equal(verdict(w, 'watcher').word, 'OPEN');
  put(w, file, '# Watch\n\nNothing changed.\n');
  const missing = verdict(w, 'watcher');
  assert.equal(missing.word, 'REJECT');
  assert.match(missing.text, /changed ticket TM-243 is missing/);
  put(w, file, '# Watch\n\nTM-243 is ready for test.\n');
  assert.equal(verdict(w, 'watcher').word, 'ACCEPT');
});

test('lead-check: the analyst needs cases, and every step a source that exists', () => {
  const w = workspace();
  const text = (src: string) => `# Cases\n\n## cart-001: Add\ntype: regression | suite: regression | tickets: TM-104 | status: ready\n\n1. Add a product. Source: ${src}\n`;
  put(w, 'docs/cases/cart.md', '# Cases\n');
  assert.match(verdict(w, 'analyst').text, /no case found/);
  put(w, 'docs/cases/cart.md', text('PRD §99.9'));
  const bad = verdict(w, 'analyst');
  assert.equal(bad.word, 'REJECT');
  assert.match(bad.text, /cart-001: source "PRD §99\.9" does not exist/);
  put(w, 'docs/cases/cart.md', text('PRD §4.1'));
  assert.equal(verdict(w, 'analyst').word, 'ACCEPT');
});

test('lead-check: every group decided with api has an api case that cites each of its API statements', () => {
  const w = workspace();
  const group = (id: string, inputs: string[], test_types: string[]) => ({ id, title: id, inputs, test_types, why: 'x' });
  put(w, 'docs/qa-team/lead/strategy-decision.json', JSON.stringify({ status: 'accepted', groups: [
    group('campaigns', ['PRD §5.1', 'API §4.1', 'API §4.2'], ['regression', 'api']),
    group('cart-badge', ['PRD §4.5', 'API §3.1'], ['regression']),
  ] }));
  const flow = '## cart-001: Add\ntype: regression | suite: regression | tickets: TM-104 | status: ready\n\n1. Add. Source: API §4.1, API §4.2\n\n';
  const api = (groupLine: string, src: string) => `## cart-005: Codes\ntype: api | suite: regression | tickets: none | status: ready\n${groupLine}\n1. Send an unknown code. Source: ${src}\n`;
  const cases = (text: string) => { put(w, 'docs/cases/cart.md', `# Cases\n\n${text}`); return verdict(w, 'analyst'); };
  const none = cases(flow);
  assert.equal(none.word, 'REJECT');
  assert.match(none.text, /group campaigns: the strategy asks for api, but no api case names this group/, 'a flow case does not count');
  assert.doesNotMatch(none.text, /cart-badge/, 'a group without api needs none');
  assert.match(cases(flow + api('', 'API §4.1, API §4.2')).text, /cart-005: an api case needs "group: <id>"[^\n]*no group line/);
  assert.match(cases(flow + api('group: cart-badge\n', 'API §3.1')).text, /cart-005: an api case needs[^\n]*cart-badge/);
  assert.match(cases(flow + api('group: campaigns\n', 'API §4.1')).text, /group campaigns: no step of its api cases cites API §4\.2/);
  assert.equal(cases(flow + api('group: campaigns\n', 'API §4.1, API §4.2')).word, 'ACCEPT');
});

test('lead-check: every ready case has a row, and a case that is not automated says why', () => {
  const w = workspace();
  put(w, 'docs/cases/cart.md', ['cart-001 ready', 'cart-002 ready', 'cart-003 blocked'].map((x) => {
    const [id, status] = x.split(' ');
    return `## ${id}: A case\ntype: regression | suite: regression | tickets: TM-104 | status: ${status}\n\n1. Add. Source: PRD §4.1\n`;
  }).join('\n'));
  const report = (...rowLines: string[]) => {
    put(w, `docs/qa-team/automation/${DATE}-web.md`, `| Case | Spec | State | Evidence |\n|---|---|---|---|\n${rowLines.join('\n')}\n`);
    return verdict(w, 'automation-engineer-web');
  };
  const one = report('| cart-001 | none | not automated | |');
  assert.equal(one.word, 'REJECT');
  assert.match(one.text, /cart-001: not automated, but the row does not say what it needs/);
  assert.match(one.text, /cart-002: a ready case without a row/);
  assert.doesNotMatch(one.text, /cart-003/, 'a blocked case needs no row');
  assert.equal(report('| cart-001 | none | not automated | step 1 needs a sellers mode |', '| cart-002 | none | not in app | x |').word, 'ACCEPT');
});

test('lead-check: a missing test id must really be missing and have a page-text line', () => {
  const w = workspace();
  const table = (id: string, line = '') => put(w, 'docs/qa-team/testid-requests.md', `| Missing testID | Blocks case(s) |\n|---|---|\n${id ? `| \`${id}\` | none |\n` : ''}\n${line}\n`);
  table('');
  assert.equal(verdict(w, 'automation-engineer').word, 'ACCEPT', 'nothing missing');
  table('product-description-text');
  assert.match(verdict(w, 'automation-engineer').text, /product-description-text: no page-text line/);
  table('product-description-text', '- `product-description-text`: on the page (/product/p-1003: "Articulated")');
  assert.equal(verdict(w, 'automation-engineer').word, 'ACCEPT');
  table('product-card-${productId}', 'product-card-${productId}: on the page (/)');
  const listed = verdict(w, 'automation-engineer');
  assert.equal(listed.word, 'REJECT');
  assert.match(listed.text, /listed as missing, but inputs\/app-testids\.txt has it/);
});

test('lead-check: a verified spec exists and has a passing live run; the row may cite a run or a batch', () => {
  const w = workspace();
  const batch = '20260316T080000Z_adhoc_web-chromium';
  const row = (ev: string) => put(w, `docs/qa-team/automation/${DATE}-web.md`, `| Case | Spec | State | Evidence |\n|---|---|---|---|\n| cart-001 | \`e2e/web/cart-001-x.spec.ts\` | verified | ${ev} |\n| cart-002 | none | not in app | not run |\n`);
  row(`PASS (batch ${batch})`);
  const none = verdict(w, 'automation-engineer-web');
  assert.equal(none.word, 'REJECT');
  assert.match(none.text, /its spec does not exist/);
  assert.match(none.text, /no passing live run/);
  put(w, 'e2e/web/cart-001-x.spec.ts', '// spec\n');
  put(w, 'results/runs.jsonl', run('cart-001', false, 'adhoc', batch) + run('cart-001', true, 'adhoc', batch, 'recorded'));
  assert.match(verdict(w, 'automation-engineer-web').text, /no passing live run/, 'a failed or a recorded run does not count');
  put(w, 'results/runs.jsonl', run('cart-001', true, 'adhoc', batch));
  assert.equal(verdict(w, 'automation-engineer-web').word, 'ACCEPT', 'a batch id');
  const reportFile = `docs/qa-team/automation/${DATE}-web.md`;
  put(w, reportFile, fs.readFileSync(path.join(w, reportFile), 'utf8').replace('`e2e/web/cart-001', '`cart-001'));
  assert.equal(verdict(w, 'automation-engineer-web').word, 'ACCEPT', 'a bare file name is looked up in e2e/web');
  row(`PASS (runId ${batch.slice(0, 16)}_cart-001_web-chromium ok)`);
  assert.equal(verdict(w, 'automation-engineer-web').word, 'ACCEPT', 'a run id');
  row('PASS (batch 20250101T000000Z_adhoc_web-chromium)');
  assert.match(verdict(w, 'automation-engineer-web').text, /no run it cites is a passing live run/);
});

test('lead-check: the runner counts are recounted in both wordings, and every failure has a class', () => {
  const w = workspace();
  const batch = '20260316T090000Z_regression_web-chromium';
  put(w, 'results/runs.jsonl', run('cart-001', true, 'regression', batch) + run('cart-002', false, 'regression', batch));
  const report = (s: string) => put(w, `docs/qa-team/runs/${DATE}-nightly.md`, `# Nightly\n\n- ${s}\n`);
  report('**web-chromium**: Pass: 1 / Fail: 1 (of 2)');
  assert.equal(verdict(w, 'runner-live').word, 'OPEN', 'classes.json is missing');
  put(w, 'docs/qa-team/runs/classes.json', '{}');
  assert.match(verdict(w, 'runner-live').text, /cart-002 failed but has no class/);
  put(w, 'docs/qa-team/runs/classes.json', '{ "cart-002": "app" }');
  assert.equal(verdict(w, 'runner-live').word, 'ACCEPT');
  report('**web-chromium: 1 passed, 1 failed, of 2 cases.**');
  assert.equal(verdict(w, 'runner-live').word, 'ACCEPT');
  report('**web-chromium: 2 passed, 0 failed, of 2 cases.**');
  assert.match(verdict(w, 'runner-live').text, /report says 2 passed, 0 failed; results\/runs\.jsonl says 1 passed, 1 failed/);
  report('all good');
  assert.match(verdict(w, 'runner-live').text, /no counts found/);
});

test('the ready cases the last live regression batch did not run are counted and named', () => {
  const w = workspace();
  const leadCheck = () => spawnSync('node', ['scripts/lead-check.ts'], { cwd: w, encoding: 'utf8', timeout: 120_000, env: { ...process.env, TEAM_CONFIG: '' } }).stdout;
  assert.equal(caseCoverage(w), null, 'no cases yet');
  assert.doesNotMatch(leadCheck(), /ready cases run/);
  put(w, 'docs/cases/cart.md', [['cart-001', 'ready'], ['cart-002', 'ready'], ['cart-003', 'blocked'], ['cart-004', 'ready']]
    .map(([id, st]) => `## ${id}: A case\ntype: api | suite: regression | tickets: none | status: ${st}\n\n1. Add. Source: PRD §4.1\n`).join('\n'));
  put(w, 'docs/cases/clarifications.md', '## C1: Open\nstatus: open\n');
  assert.deepEqual(caseCoverage(w), { ready: 3, run: 0, notRun: ['cart-001', 'cart-002', 'cart-004'] });
  const batch = (n: number, suite = 'regression') => `20260316T0${n}0000Z_${suite}_web-chromium`;
  put(w, 'results/runs.jsonl',
    run('cart-004', true, 'regression', batch(7)) // an earlier batch
    + run('cart-001', true, 'regression', batch(8)) + run('cart-002', false, 'regression', batch(8)) // a failed case was run
    + run('cart-004', true, 'adhoc', batch(9, 'adhoc')) + run('cart-004', true, 'regression', batch(9), 'recorded'));
  assert.deepEqual(caseCoverage(w), { ready: 3, run: 2, notRun: ['cart-004'] });
  assert.match(leadCheck(), /^ready cases run: 2 of 3; not run: cart-004$/m);
  assert.equal(coverageLine({ ready: 2, run: 2, notRun: [] }), 'ready cases run: 2 of 2');
});

test('report --nightly in a workspace only prints without --out, and writes with it', () => {
  const w = workspace();
  put(w, 'results/runs.jsonl', run('cart-001', true, 'regression', '20260316T090000Z_regression_web-chromium'));
  const runsDir = path.join(w, 'docs/qa-team/runs');
  const list = () => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir).sort() : []);
  const before = list();
  const cli = (args: string[]) => spawnSync('node', ['runner/src/cli.ts', 'report', '--nightly', ...args], { cwd: w, encoding: 'utf8', timeout: 60_000 });
  // the runner's imports resolve through the link a role call makes
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(w, 'node_modules'), 'dir');
  const r = cli([]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Pass: 1 \/ Fail: 0[\s\S]*not written/);
  assert.deepEqual(list(), before, 'no file is left behind');
  const out = path.join(w, 'n.md');
  assert.equal(cli(['--out', out]).status, 0);
  assert.ok(fs.existsSync(out));
});

test('the inputs fingerprint follows the paths and the content, not the folder', () => {
  const a = tmp(), b = tmp();
  for (const d of [a, b]) { put(d, 'docs/prd.md', 'one'); put(d, 'flows.md', 'two'); }
  assert.equal(inputsFingerprint(a), inputsFingerprint(b));
  put(b, 'docs/prd.md', 'changed');
  assert.notEqual(inputsFingerprint(a), inputsFingerprint(b));
  put(b, 'docs/prd.md', 'one');
  fs.renameSync(path.join(b, 'flows.md'), path.join(b, 'flows2.md'));
  assert.notEqual(inputsFingerprint(a), inputsFingerprint(b));
  assert.throws(() => inputsFingerprint(tmp()), /no files/);
});

test('team-round.sh refuses a base without a fingerprint or from other sources, before it resets the workspace', () => {
  const t = tmp();
  const base = path.join(t, 'base');
  const w = path.join(t, 'ws');
  put(w, 'keep.txt', 'mine');
  put(base, 'docs/qa-team/lead/strategy-decision.json', '{}');
  const round = () => spawnSync('bash', ['scripts/team-round.sh', 'baseline-clean', 'on', '--from', 'lead', '--base', base, '--dry'], {
    cwd: ROOT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, QA_WORKSPACE: w },
  });
  put(base, 'round.txt', 'scenario=baseline-clean\n');
  const none = round();
  assert.equal(none.status, 2, none.stdout + none.stderr);
  assert.match(none.stderr, /no inputs fingerprint/);
  put(base, 'round.txt', 'inputs=0000\nscenario=baseline-clean\n');
  const stale = round();
  assert.equal(stale.status, 2, stale.stdout + stale.stderr);
  assert.match(stale.stderr, /the sources changed/);
  assert.equal(fs.readFileSync(path.join(w, 'keep.txt'), 'utf8'), 'mine');
});
