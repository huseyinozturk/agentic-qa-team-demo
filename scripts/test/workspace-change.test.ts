// Tests for applying and reverting a change in the workspace (phase 7D-1): only
// inputs/ and the marker move, the team's work stays byte for byte, the app
// state follows, refresh clears the applied field, and the refusals name their
// reason. No model or app is started; MOCK_STATE_DIR is a temporary folder.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHANGE = 'change-rename-chat';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-change-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const walk = (dir: string): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : [];
const snap = (dir: string, skip: (rel: string) => boolean = () => false) =>
  walk(dir).map((f) => path.relative(dir, f)).filter((r) => !skip(r)).sort().map((r) => `${r}:${crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex')}`).join('\n');
const inChange = (r: string) => r === '.workspace.json' || r.startsWith('inputs/');

const ws = (args: string[], dir: string, state: string) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, QA_WORKSPACE: dir, MOCK_STATE_DIR: state },
    encoding: 'utf8',
    timeout: 300_000,
  });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

function newWs() {
  const dir = path.join(tmp(), 'workspace');
  const state = path.join(tmp(), 'state');
  const r = ws(['init', '--scenario', 'baseline-clean'], dir, state);
  assert.equal(r.status, 0, out(r));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  put('docs/cases/cart-001.md', '# cart-001\nStep: tap Add to cart. Source: PRD §4.1\n');
  put('e2e/web/cart-001-add.spec.ts', "await page.getByTestId('add-to-cart-button').click();\n");
  put('results/runs.jsonl', '{"caseId":"cart-001","status":"pass","mode":"live"}\n');
  put('docs/qa-team/lead/strategy.json', '{"groups":[]}\n');
  return { dir, state };
}

test('change-apply replaces only inputs/ and records the change; change-revert restores every byte', () => {
  const { dir, state } = newWs();
  const base = snap(dir);
  const baseOther = snap(dir, inChange);
  const list = JSON.parse(ws(['changes', '--json'], dir, state).stdout);
  assert.ok(list.changes.map((c: any) => c.name).includes(CHANGE));
  assert.ok(list.changes.find((c: any) => c.name === CHANGE).ids.includes('CHG-add-to-basket'));
  assert.equal(list.applied, null);

  const a = ws(['change-apply', CHANGE], dir, state);
  assert.equal(a.status, 0, out(a));
  assert.match(out(a), /applied to the app/);
  assert.equal(snap(dir, inChange), baseOther, 'nothing but inputs/ and the marker changes');
  assert.ok(read(dir, 'inputs/chat/general.json').includes('add-to-basket-button'), 'the announcement is in the workspace chat');
  const marker = JSON.parse(read(dir, '.workspace.json'));
  assert.equal(marker.change, CHANGE);
  assert.ok(marker.changeAt);
  assert.equal(marker.scenario, 'baseline-clean');
  assert.equal(JSON.parse(read(state, 'state.json')).scenario, CHANGE, 'the app state follows');
  const st = JSON.parse(ws(['status', '--json'], dir, state).stdout);
  assert.equal(st.change.name, CHANGE);
  assert.equal(JSON.parse(ws(['changes', '--json'], dir, state).stdout).applied.name, CHANGE);

  const r = ws(['change-revert'], dir, state);
  assert.equal(r.status, 0, out(r));
  assert.equal(snap(dir), base, 'revert brings back every byte, the marker included');
  assert.equal(JSON.parse(read(state, 'state.json')).scenario, 'baseline-clean');
  assert.equal(JSON.parse(ws(['status', '--json'], dir, state).stdout).change, null);
});

test('refresh while a change is applied clears the marker fields and says the app was not touched', () => {
  const { dir, state } = newWs();
  assert.equal(ws(['change-apply', CHANGE], dir, state).status, 0);
  const rf = ws(['refresh'], dir, state);
  assert.equal(rf.status, 0, out(rf));
  assert.match(out(rf), /the applied change was reset/);
  assert.match(out(rf), /app was not touched/);
  const marker = JSON.parse(read(dir, '.workspace.json'));
  assert.equal(marker.change, undefined);
  assert.equal(marker.changeAt, undefined);
  assert.ok(!read(dir, 'inputs/chat/general.json').includes('add-to-basket-button'), 'the plain inputs are back');
});

test('the refusals: no workspace names init, a non-change scenario, already applied, nothing to revert', () => {
  const none = path.join(tmp(), 'nothing');
  for (const args of [['change-apply', CHANGE], ['change-revert']]) {
    const r = ws(args, none, path.join(tmp(), 'state'));
    assert.equal(r.status, 2, out(r));
    assert.match(out(r), /init/);
  }
  const { dir, state } = newWs();
  assert.equal(ws(['change-apply'], dir, state).status, 2, 'no scenario named');
  const notChange = ws(['change-apply', 'baseline-clean'], dir, state);
  assert.equal(notChange.status, 2, out(notChange));
  assert.match(out(notChange), /not a change scenario: baseline-clean/);
  assert.equal(ws(['change-apply', 'no-such-scenario'], dir, state).status, 2);
  assert.equal(JSON.parse(read(dir, '.workspace.json')).change, undefined, 'a refused apply leaves the marker alone');
  assert.equal(ws(['change-revert'], dir, state).status, 2, 'nothing to revert');
  assert.equal(ws(['change-apply', CHANGE], dir, state).status, 0);
  const again = ws(['change-apply', CHANGE], dir, state);
  assert.equal(again.status, 2, out(again));
  assert.match(out(again), /already applied/);
  assert.equal(JSON.parse(ws(['status', '--json'], dir, state).stdout).change.name, CHANGE);
});
