// Tests for the opt-in tool trace of scripts/run-agent.sh: with QA_TRACE=1 the
// call asks for stream-json, the tool_use events become one row each in
// tools.log (in order, redacted, cut to 200 characters), Skill calls print a
// line, and the result event still writes the cost row and the denials. Without
// QA_TRACE the arguments stay exactly the json ones. A fake claude prints a
// prepared stream - no model is called. Temp folders are removed after.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-test-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// the fake claude: records its arguments and prints the prepared payload
function makeFake(events: unknown[] | string): { dir: string; argLog: string } {
  const dir = tmp();
  const argLog = path.join(dir, 'argv.log');
  const payload = path.join(dir, 'payload.txt');
  const text = Array.isArray(events) ? events.map((e) => JSON.stringify(e)).join('\n') + '\n' : events;
  fs.writeFileSync(payload, text);
  fs.writeFileSync(path.join(dir, 'claude'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${argLog}'\ncat '${payload}'\n`, { mode: 0o755 });
  return { dir, argLog };
}

const RESULT = {
  type: 'result',
  result: 'done',
  usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
  duration_ms: 1200,
  num_turns: 3,
  total_cost_usd: 0.05,
  permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'cat secrets.txt' } }],
};

const run = (stub: string, cost: string, env: Record<string, string> = {}) =>
  spawnSync('bash', [path.join(ROOT, 'scripts', 'run-agent.sh'), 'watcher', 't-1', 'Do the task.'], {
    cwd: ROOT,
    env: { ...process.env, PATH: `${stub}:${process.env.PATH}`, COST_TSV: cost, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY', QA_AUTH: 'api', ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });

test('without QA_TRACE the arguments are the json ones, with no stream-json or verbose', () => {
  const fake = makeFake([{ ...RESULT, type: undefined, permission_denials: [] }]);
  const work = tmp();
  const r = run(fake.dir, path.join(work, 'cost.tsv'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const argv = fs.readFileSync(fake.argLog, 'utf8');
  assert.match(argv, /--output-format json/);
  assert.doesNotMatch(argv, /stream-json/);
  assert.doesNotMatch(argv, /--verbose/);
  assert.ok(!fs.existsSync(path.join(work, 'tools.log')), 'no tools.log without trace');
});

test('the recording folder reaches the agent in both auth modes, and nothing is added without it', () => {
  for (const auth of ['api', 'subscription']) {
    const fake = makeFake([{ ...RESULT, type: undefined, permission_denials: [] }]);
    const seen = path.join(fake.dir, 'seen.log');
    const script = `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '[%s]\\n' "\${QA_SHOW_DIR-unset}" >> '${seen}'
cat '${path.join(fake.dir, 'payload.txt')}'
`;
    fs.writeFileSync(path.join(fake.dir, 'claude'), script, { mode: 0o755 });
    const cost = path.join(tmp(), 'cost.tsv');
    for (const dir of ['', '/tmp/my recordings']) {
      const r = run(fake.dir, cost, { QA_AUTH: auth, QA_SHOW_DIR: dir });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
    assert.equal(fs.readFileSync(seen, 'utf8'), '[unset]\n[/tmp/my recordings]\n', auth);
  }
});

test('QA_TRACE=1 asks for stream-json and writes one ordered, redacted row per tool call', () => {
  const secret = 'sk' + '-ant-' + 'abcdefghijklmnopqrstuvwxyz';
  const fake = makeFake([
    { type: 'system', subtype: 'init' },
    'this line is not json and is skipped',
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Bash', input: { command: `token=${secret} node scripts/lead-check.ts ${'x'.repeat(300)}` } },
        ],
      },
    },
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Read', input: { file_path: 'docs/cases/auth.md' } },
          { type: 'tool_use', name: 'Skill', input: { skill: 'web-testing' } },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'e2e/web/auth-001.spec.ts' } },
        ],
      },
    },
    RESULT,
  ]);
  const work = tmp();
  const r = run(fake.dir, path.join(work, 'cost.tsv'), { QA_TRACE: '1' });
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const argv = fs.readFileSync(fake.argLog, 'utf8');
  assert.match(argv, /--output-format stream-json --verbose/);

  const rows = fs.readFileSync(path.join(work, 'tools.log'), 'utf8').trim().split('\n');
  assert.equal(rows.length, 4, 'one row per tool_use, in call order');
  for (const row of rows) assert.equal(row.split('\t').length, 6, `six cells: ${row}`);
  const cells = rows.map((row) => row.split('\t'));
  assert.deepEqual(cells.map((c) => c[3]), ['1', '2', '3', '4'], 'the sequence is 1..n');
  assert.deepEqual(cells.map((c) => c[4]), ['Bash', 'Read', 'Skill', 'Edit']);
  for (const c of cells) {
    assert.match(c[0], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(c[1], 'watcher');
    assert.equal(c[2], 't-1');
  }
  assert.match(cells[0][5], /\[REDACTED:key-value\]/);
  assert.ok(!cells[0][5].includes(secret), 'the secret never reaches tools.log');
  assert.equal(cells[0][5].length, 200, 'the summary is cut to 200 characters');
  assert.equal(cells[1][5], 'docs/cases/auth.md');
  assert.equal(cells[2][5], 'web-testing');
  assert.equal(cells[3][5], 'e2e/web/auth-001.spec.ts');

  assert.match(r.stdout, /^run-agent: skill web-testing$/m);
  assert.ok(!r.stdout.includes(secret), 'the secret is never printed');

  // the result event still writes the cost row and the denial of the same run
  const cost = fs.readFileSync(path.join(work, 'cost.tsv'), 'utf8').trim().split('\n');
  assert.equal(cost.length, 2);
  assert.equal(cost[0].split('\t').at(-1), 'auth');
  const denial = fs.readFileSync(path.join(work, 'denials.log'), 'utf8').trim().split('\n');
  assert.equal(denial.length, 1);
  assert.equal(denial[0].split('\t')[3], 'Bash');
  assert.match(r.stdout, /^cost logged: .*0\.0500/m);
});

test('a stream without a result event fails like a broken json result, and writes no cost row', () => {
  const fake = makeFake([
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
  ]);
  const work = tmp();
  const r = run(fake.dir, path.join(work, 'cost.tsv'), { QA_TRACE: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no result event/);
  assert.ok(!fs.existsSync(path.join(work, 'cost.tsv')), 'no cost row without a result');
  assert.ok(!fs.existsSync(path.join(work, 'tools.log')), 'no tool log without a result');
});
