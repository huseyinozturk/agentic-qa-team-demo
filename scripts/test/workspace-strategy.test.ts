// Tests for the phase 7B-2 strategy step in the workspace CLI: the brief that
// init/refresh install, run-role qa-lead --step strategy, the owner's decision
// (accept/edit/stale), the analyst gate and the prompt sentence. A fake claude
// stands in front of the real one, so no model is ever called; the workspace is
// a temporary folder outside the repository and is removed in the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-03-16';
const STRATEGY_BRIEF = `docs/qa-team/lead/tasks/${DATE}-bench-qa-lead-strategy.md`;

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-strategy-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const group = (o: Record<string, unknown> = {}) => ({ id: 'sign-in', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1'], test_types: ['smoke', 'api'], why: 'The core path.', ...o });
const proposal = (...g: any[]) => JSON.stringify({ groups: g.length ? g : [group(), group({ id: 'cart-limit', title: 'Cart limit', inputs: ['PRD §4.2'], test_types: ['regression'] })] }, null, 2);

// a fake claude: auth, a cost line, and the proposal the test prepared for the strategy step
function makeStub() {
  const dir = tmp();
  fs.writeFileSync(
    path.join(dir, 'claude'),
    `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
role="\${QA_ROLE:-unknown}"
printf '%s\\t%s\\n' "$role" "$*" >> "$D/calls.log"
case "\${@: -1}" in *bench-qa-lead-strategy*) [ -f "$D/propose" ] && { mkdir -p docs/qa-team/lead; cp "$D/propose" docs/qa-team/lead/strategy.json; } ;; esac
printf '{"type":"result","result":"ok","total_cost_usd":0.5,"usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":5},"duration_ms":1000,"num_turns":2}\\n'
`,
    { mode: 0o755 },
  );
  return {
    dir,
    propose: (text: string | null) => {
      const f = path.join(dir, 'propose');
      if (text === null) fs.rmSync(f, { force: true });
      else fs.writeFileSync(f, text);
    },
    calls: (): { role: string; args: string }[] =>
      fs.existsSync(path.join(dir, 'calls.log'))
        ? read(dir, 'calls.log').split('\n').filter(Boolean).map((l) => { const [role, ...rest] = l.split('\t'); return { role, args: rest.join('\t') }; })
        : [],
  };
}
type Stub = ReturnType<typeof makeStub>;

const ws = (stub: Stub, args: string[], extra: Record<string, string> = {}) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, PATH: `${stub.dir}:${process.env.PATH}`, QA_AUTH: 'subscription', ...extra },
    encoding: 'utf8',
    timeout: 120_000,
  });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const view = (stub: Stub, env: Record<string, string>) => JSON.parse(ws(stub, ['strategy', '--json'], env).stdout);
const readRuns = (dir: string) =>
  fs.readdirSync(path.join(dir, '.runs')).filter((x) => x.endsWith('.json')).map((x) => JSON.parse(read(dir, '.runs', x))).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
const tmpFile = (text: string) => { const f = path.join(tmp(), 'f.json'); fs.writeFileSync(f, text); return f; };

function newWs(stub: Stub) {
  const dir = path.join(tmp(), 'ws');
  const env = { QA_WORKSPACE: dir };
  assert.equal(ws(stub, ['init', '--scenario', 'baseline-clean'], env).status, 0);
  return { dir, env };
}
const lead = (dir: string, n: string) => path.join(dir, 'docs/qa-team/lead', n);

test('init and refresh install the strategy brief; the brief name is editable and the role briefs stay five', () => {
  const stub = makeStub();
  const { dir, env } = newWs(stub);
  const tpl = read(ROOT, 'scripts/bench/briefs/qa-lead-strategy.md').replaceAll('<date>', DATE);
  assert.equal(read(dir, STRATEGY_BRIEF), tpl, 'the template with the scenario clock date');
  const tasks = fs.readdirSync(path.join(dir, 'docs/qa-team/lead/tasks')).sort();
  for (const n of ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead', 'qa-lead-strategy']) {
    assert.ok(tasks.includes(`${DATE}-bench-${n}.md`), `the brief ${n}: ${tasks}`);
  }
  const st = JSON.parse(ws(stub, ['status', '--json'], env).stdout);
  assert.deepEqual(st.roles.map((r: any) => r.role), ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']);
  assert.ok(st.roles.every((r: any) => r.brief && !/strategy/.test(r.brief.file)), 'no role brief is the strategy brief');
  assert.equal(st.strategy.exists, true);
  assert.equal(st.strategy.state, 'none');
  assert.equal(st.strategy.brief.file, STRATEGY_BRIEF);
  assert.equal(st.strategy.brief.edited, false);
  assert.equal(st.strategy.proposal.exists, false);
  assert.equal(st.strategy.decision, null);

  // no workspace: the view says so
  assert.equal(JSON.parse(ws(stub, ['strategy', '--json'], { QA_WORKSPACE: path.join(tmp(), 'nope') }).stdout).exists, false);

  // edit keeps the original once; refresh resets it and says "strategy brief"
  const edited = tpl + '\nExtra line.\n';
  assert.equal(ws(stub, ['brief-set', 'qa-lead-strategy', '--file', tmpFile(edited)], env).status, 0);
  assert.equal(read(dir, STRATEGY_BRIEF), edited);
  assert.equal(read(dir, STRATEGY_BRIEF + '.orig'), tpl);
  assert.equal(view(stub, env).brief.edited, true);
  const r = ws(stub, ['refresh'], env);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /strategy brief/);
  assert.equal(read(dir, STRATEGY_BRIEF), tpl);
  assert.ok(!fs.existsSync(path.join(dir, STRATEGY_BRIEF + '.orig')));
  assert.equal(ws(stub, ['brief-reset', 'qa-lead-strategy'], env).status, 2, 'not edited any more');
  assert.equal(ws(stub, ['brief-set', 'qa-lead-nonsense', '--file', tmpFile('x')], env).status, 2);
  assert.equal(ws(stub, ['strategy'], env).status, 0);
  assert.match(ws(stub, ['strategy'], env).stdout, /^strategy: none$/m);
});

test('run-role qa-lead --step strategy: the call, the record, the refusals and the role card', () => {
  const stub = makeStub();
  const { dir, env } = newWs(stub);
  stub.propose(proposal());
  assert.equal(ws(stub, ['run-role', 'qa-lead', '--step', 'nonsense'], env).status, 2);
  const other = ws(stub, ['run-role', 'analyst', '--step', 'strategy'], env);
  assert.equal(other.status, 2, out(other));
  assert.match(out(other), /qa-lead/);
  assert.equal(stub.calls().length, 0, 'no call for a refused step');

  const r = ws(stub, ['run-role', 'qa-lead', '--step', 'strategy'], env);
  assert.equal(r.status, 0, out(r));
  assert.equal(stub.calls().length, 1);
  assert.equal(stub.calls()[0].role, 'qa-lead');
  assert.ok(stub.calls()[0].args.includes(`Work your brief: ${STRATEGY_BRIEF}.`));

  const runs = readRuns(dir);
  const rec = runs[0];
  assert.equal(rec.role, 'qa-lead');
  assert.equal(rec.step, 'strategy');
  assert.equal(rec.status, 'done');
  assert.equal(rec.usd, 0.5);
  const s = view(stub, env);
  assert.equal(s.state, 'proposed');
  assert.equal(s.proposal.valid, true);
  assert.equal(s.proposal.groups.length, 2);
  assert.equal(s.lastRun.id, rec.id);
  assert.equal(JSON.parse(ws(stub, ['status', '--json'], env).stdout).roles[4].lastRun, null, 'a strategy run is not the lead review run');

  // the plain lead run uses the review brief and has no step
  assert.equal(ws(stub, ['run-role', 'qa-lead'], env).status, 0);
  assert.ok(stub.calls()[1].args.includes(`Work your brief: docs/qa-team/lead/tasks/${DATE}-bench-qa-lead.md.`));
  const plain = readRuns(dir).find((x) => x.id !== rec.id);
  assert.equal(plain.step, undefined);
  assert.equal(JSON.parse(ws(stub, ['status', '--json'], env).stdout).roles[4].lastRun.id, plain.id);
});

test('strategy-decide: accept, edit, the refusals and a new proposal makes the decision stale', () => {
  const stub = makeStub();
  const { dir, env } = newWs(stub);
  const none = ws(stub, ['strategy-decide', '--accept'], env);
  assert.equal(none.status, 2, out(none));
  assert.match(out(none), /not proposed/);
  assert.ok(!fs.existsSync(lead(dir, 'strategy-decision.json')));
  assert.equal(ws(stub, ['strategy-decide'], env).status, 2, 'usage');

  // an invalid proposal cannot be accepted and says why
  fs.writeFileSync(lead(dir, 'strategy.json'), proposal(group({ test_types: ['unit'] })));
  assert.equal(view(stub, env).state, 'invalid');
  const inv = ws(stub, ['strategy-decide', '--accept'], env);
  assert.equal(inv.status, 2, out(inv));
  assert.match(out(inv), /invalid test type "unit"/);
  assert.ok(!fs.existsSync(lead(dir, 'strategy-decision.json')));

  // a good proposal is accepted as it is
  const text = proposal();
  fs.writeFileSync(lead(dir, 'strategy.json'), text);
  assert.equal(view(stub, env).state, 'proposed');
  assert.equal(ws(stub, ['strategy-decide', '--accept'], env).status, 0);
  const d = JSON.parse(read(lead(dir, 'strategy-decision.json')));
  assert.equal(d.status, 'accepted');
  assert.deepEqual(d.groups, JSON.parse(text).groups);
  assert.equal(d.proposalSha, crypto.createHash('sha256').update(text).digest('hex'));
  assert.ok(Date.parse(d.decidedAt) > 0);
  assert.equal(read(lead(dir, 'strategy.json')), text, 'the proposal is never changed');
  assert.equal(view(stub, env).state, 'accepted');
  assert.equal(view(stub, env).decision.stale, false);

  // the owner's edit
  const edited = JSON.parse(text).groups;
  edited[0].test_types = ['smoke'];
  edited[1].test_types = ['regression', 'api'];
  const e = ws(stub, ['strategy-decide', '--file', tmpFile(JSON.stringify({ groups: edited }))], env);
  assert.equal(e.status, 0, out(e));
  const d2 = JSON.parse(read(lead(dir, 'strategy-decision.json')));
  assert.equal(d2.status, 'edited');
  assert.deepEqual(d2.groups[0].test_types, ['smoke']);
  assert.equal(view(stub, env).state, 'edited');
  assert.equal(read(lead(dir, 'strategy.json')), text);
  // a bad edit changes nothing
  const before = read(lead(dir, 'strategy-decision.json'));
  const bad = ws(stub, ['strategy-decide', '--file', tmpFile(JSON.stringify({ groups: [group({ test_types: ['security'] })] }))], env);
  assert.equal(bad.status, 2, out(bad));
  assert.match(out(bad), /security/);
  assert.equal(read(lead(dir, 'strategy-decision.json')), before);
  assert.equal(ws(stub, ['strategy-decide', '--file', path.join(tmp(), 'missing.json')], env).status, 2);

  // a new proposal: stale until decided again
  fs.writeFileSync(lead(dir, 'strategy.json'), proposal(group({ id: 'other' })));
  assert.equal(view(stub, env).state, 'stale');
  assert.equal(view(stub, env).decision.stale, true);
  assert.equal(ws(stub, ['strategy-decide', '--accept'], env).status, 0);
  assert.equal(view(stub, env).state, 'accepted');
});

test('the analyst waits for the owner; the other roles never do', () => {
  const stub = makeStub();
  const { dir, env } = newWs(stub);
  assert.equal(ws(stub, ['run-role', 'analyst'], env).status, 0);
  assert.ok(!stub.calls()[0].args.includes('strategy-decision.json'), 'no proposal, no strategy sentence');

  fs.writeFileSync(lead(dir, 'strategy.json'), proposal());
  const n = stub.calls().length;
  const wait = ws(stub, ['run-role', 'analyst'], env);
  assert.equal(wait.status, 2, out(wait));
  assert.match(out(wait), /decide the test strategy first/);
  assert.equal(stub.calls().length, n, 'no call');
  assert.equal(ws(stub, ['run-role', 'watcher'], env).status, 0, 'the other roles are never gated');
  assert.equal(ws(stub, ['run-role', 'qa-lead'], env).status, 0);

  assert.equal(ws(stub, ['strategy-decide', '--accept'], env).status, 0);
  assert.equal(ws(stub, ['run-role', 'analyst'], env).status, 0);
  const call = stub.calls().at(-1)!;
  assert.equal(call.role, 'analyst');
  assert.ok(call.args.includes(`Work your brief: docs/qa-team/lead/tasks/${DATE}-bench-analyst.md.`));
  assert.ok(call.args.includes('docs/qa-team/lead/strategy-decision.json'));
  for (const t of ['smoke', 'regression', 'api']) assert.ok(call.args.includes(t), `the prompt names ${t}`);
  assert.equal(read(dir, `docs/qa-team/lead/tasks/${DATE}-bench-analyst.md`), read(ROOT, 'scripts/bench/briefs/analyst.md').replaceAll('<date>', DATE));

  // a new proposal makes the decision stale: refused again
  fs.writeFileSync(lead(dir, 'strategy.json'), proposal(group({ id: 'changed' })));
  const stale = ws(stub, ['run-role', 'analyst'], env);
  assert.equal(stale.status, 2, out(stale));
  assert.match(out(stale), /decide the test strategy first/);
});

test('refresh keeps the proposal and the decision byte for byte', () => {
  const stub = makeStub();
  const { dir, env } = newWs(stub);
  const tpl = read(ROOT, 'scripts/bench/briefs/qa-lead-strategy.md').replaceAll('<date>', DATE);
  fs.writeFileSync(lead(dir, 'strategy.json'), proposal());
  assert.equal(ws(stub, ['strategy-decide', '--accept'], env).status, 0);
  const before = { p: read(lead(dir, 'strategy.json')), d: read(lead(dir, 'strategy-decision.json')) };
  const r = ws(stub, ['refresh', '--scenario', 'conflicting-specs'], env);
  assert.equal(r.status, 0, out(r));
  assert.equal(read(lead(dir, 'strategy.json')), before.p, 'the proposal is untouched');
  assert.equal(read(lead(dir, 'strategy-decision.json')), before.d, 'the decision is untouched');
  assert.equal(view(stub, env).state, 'accepted');
  assert.equal(read(dir, STRATEGY_BRIEF), tpl, 'the strategy brief is reset to the scenario text');
});
