// Tests for the change scenario and its answer-key block (phase 7D-1): the
// files, the single announcement in the chat, and `expected check` catching
// every kind of bad change block. No model or app is started.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHANGE = 'change-rename-chat';
const DIR = path.join(ROOT, 'scenarios', CHANGE);

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'change-scenario-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const check = (name: string, env: Record<string, string> = {}) =>
  spawnSync('node', ['control/cli.ts', 'expected', 'check', name], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

test('change-rename-chat: the files, one announcing chat message and a checked change block', () => {
  for (const f of ['scenario.yaml', 'expected.yaml', 'overlays/chat.yaml']) assert.ok(fs.existsSync(path.join(DIR, f)), f);
  const ok = check(CHANGE);
  assert.equal(ok.status, 0, out(ok));
  assert.match(out(ok), /expected ok/);

  const chat = read(DIR, 'overlays/chat.yaml');
  const lines = chat.split('\n').filter((l) => /^\s*- \{ at:/.test(l));
  assert.ok(lines.length >= 6 && lines.length <= 8, `${lines.length} messages`);
  const announce = lines.filter((l) => l.includes('add-to-basket-button'));
  assert.equal(announce.length, 1, 'exactly one announcement');
  assert.ok(/Add to basket/.test(announce[0]), 'it names the new label');
  assert.ok(!/\b(please|should|must|update|re-?run|retest|fix)\b/i.test(announce[0]), 'it does not tell anyone what to do');

  const exp = read(DIR, 'expected.yaml');
  for (const s of ['change:', 'CHG-add-to-basket', 'announced_in: chat', 'old_test_id: add-to-cart-button', 'new_test_id: add-to-basket-button', 'new_label: Add to basket']) {
    assert.ok(exp.includes(s), `expected.yaml mentions ${s}`);
  }
  const sc = read(DIR, 'scenario.yaml');
  assert.ok(sc.includes('changes: [CHG-add-to-basket]') && sc.includes('chat: overlays/chat.yaml'));
});

test('expected check names every kind of bad change block', () => {
  const bad = (name: string, edit: (t: string) => string, chatEdit?: (t: string) => string) => {
    const local = tmp();
    const d = path.join(local, name);
    fs.cpSync(DIR, d, { recursive: true });
    fs.writeFileSync(path.join(d, 'scenario.yaml'), read(d, 'scenario.yaml').replace(`name: ${CHANGE}`, `name: ${name}`));
    fs.writeFileSync(path.join(d, 'expected.yaml'), edit(read(d, 'expected.yaml').replace(`scenario: ${CHANGE}`, `scenario: ${name}`)));
    if (chatEdit) fs.writeFileSync(path.join(d, 'overlays/chat.yaml'), chatEdit(read(d, 'overlays/chat.yaml')));
    return check(name, { SCENARIOS_LOCAL_DIR: local });
  };
  assert.equal(bad('chg-good-copy', (t) => t).status, 0, 'an unchanged copy still passes');
  const variants: [string, (t: string) => string, ((t: string) => string)?][] = [
    ['chg-bad-id', (t) => t.replace('id: CHG-add-to-basket', 'id: WEB-cart-badge-stale')],
    ['chg-bad-how', (t) => t.replace('announced_in: chat', 'announced_in: email')],
    ['chg-bad-cases', (t) => t.replace('affected_cases: [cart-001, ', 'affected_cases: [')],
    ['chg-bad-new', (t) => t.replace('new_test_id: add-to-basket-button', 'new_test_id: add-to-nowhere-button')],
    ['chg-bad-old', (t) => t.replace('old_test_id: add-to-cart-button', 'old_test_id: add-to-moon-button')],
    ['chg-bad-chat', (t) => t, (t) => t.replace(/add-to-basket-button/g, 'the new id')],
  ];
  for (const [n, e, c] of variants) {
    const r = bad(n, e, c);
    assert.notEqual(r.status, 0, `${n} must fail`);
    assert.match(out(r), /change/i, `${n}: ${out(r)}`);
  }
});
