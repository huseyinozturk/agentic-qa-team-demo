// Tests for the permission denials of scripts/run-agent.sh: the stdout lines,
// the log next to the cost log (date, role, task, tool, input), redaction and
// the 200-character cut. A fake claude prints the result - no model is called.
// Every test writes its cost and denial logs to a private folder; the temp
// folders are removed by the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'denials-test-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const RESULT = {
  result: 'ok',
  usage: { input_tokens: 100, output_tokens: 10 },
  duration_ms: 1200,
  num_turns: 3,
  total_cost_usd: 0.05,
};

// the fake claude: prints the result JSON file it was given, nothing else
function makeFake(result: unknown): string {
  const dir = tmp();
  const file = path.join(dir, 'result.json');
  fs.writeFileSync(file, JSON.stringify(result) + '\n');
  fs.writeFileSync(path.join(dir, 'claude'), `#!/usr/bin/env bash\ncat '${file}'\n`, { mode: 0o755 });
  return dir;
}

const run = (stub: string, cost: string) =>
  spawnSync('bash', [path.join(ROOT, 'scripts', 'run-agent.sh'), 'watcher', 't-1', 'Do the task.'], {
    cwd: ROOT,
    env: { ...process.env, PATH: `${stub}:${process.env.PATH}`, COST_TSV: cost, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY', QA_AUTH: 'api' },
    encoding: 'utf8',
    timeout: 30_000,
  });

const deniedLines = (stdout: string) => stdout.split('\n').filter((l) => l.startsWith('run-agent: denied '));

test('two denials: one stdout line each, two tab-separated records, one cost row', () => {
  const work = tmp();
  const stub = makeFake({
    ...RESULT,
    permission_denials: [
      { tool_name: 'Bash', tool_input: { command: 'node scripts/lead-check.ts 2>&1 | head' }, rule: 'extra field' },
      { tool_name: 'Write', tool_input: { file_path: 'docs/x.md', content: 'note' } },
    ],
  });
  const r = run(stub, path.join(work, 'cost.tsv'));
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const lines = deniedLines(r.stdout);
  assert.equal(lines.length, 2, 'one line per denial');
  assert.equal(lines[0], 'run-agent: denied Bash: node scripts/lead-check.ts 2>&1 | head');
  assert.match(lines[1], /^run-agent: denied Write: \{"file_path":"docs\/x\.md","content":"note"\}$/);

  const rows = fs.readFileSync(path.join(work, 'denials.log'), 'utf8').trim().split('\n');
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(row.split('\t').length, 5, `five cells (date, role, task, tool, input): ${row}`);
  const first = rows[0].split('\t');
  assert.match(first[0], /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(first[1], 'watcher');
  assert.equal(first[2], 't-1');
  assert.equal(first[3], 'Bash');
  assert.equal(first[4], 'node scripts/lead-check.ts 2>&1 | head');
  const second = rows[1].split('\t');
  assert.equal(second[3], 'Write');
  assert.match(second[4], /"file_path":"docs\/x\.md"/);

  // cost.tsv keeps its header and exactly one row
  const cost = fs.readFileSync(path.join(work, 'cost.tsv'), 'utf8').trim().split('\n');
  assert.equal(cost.length, 2);
  assert.equal(cost[0].split('\t').at(-1), 'auth', 'the columns are unchanged');
});

test('no permission_denials, an empty array and a non-array: no lines, no file, one cost row', () => {
  const cases: unknown[] = [
    RESULT,
    { ...RESULT, permission_denials: [] },
    { ...RESULT, permission_denials: { missed: true } },
  ];
  for (const result of cases) {
    const work = tmp();
    const r = run(makeFake(result), path.join(work, 'cost.tsv'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(deniedLines(r.stdout), [], 'nothing is printed without a denial');
    assert.ok(!fs.existsSync(path.join(work, 'denials.log')), 'no denials.log is created');
    assert.equal(fs.readFileSync(path.join(work, 'cost.tsv'), 'utf8').trim().split('\n').length, 2);
  }
});

test('the input is redacted like scripts/redact.ts and cut to 200 characters', () => {
  const work = tmp();
  const secret = 'sk' + '-ant-' + 'abcdefghijklmnopqrstuvwxyz';
  const stub = makeFake({
    ...RESULT,
    permission_denials: [{ tool_name: 'Bash', tool_input: { command: `token=${secret} node scripts/lead-check.ts ${'x'.repeat(300)}` } }],
  });
  const r = run(stub, path.join(work, 'cost.tsv'));
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const lines = deniedLines(r.stdout);
  assert.equal(lines.length, 1);
  assert.ok(!r.stdout.includes(secret), 'the secret is never printed');
  assert.match(lines[0], /\[REDACTED:key-value\]/);
  const input = fs.readFileSync(path.join(work, 'denials.log'), 'utf8').trim().split('\n')[0].split('\t')[4];
  assert.ok(input.length <= 200, `the input is cut to 200 characters (got ${input.length})`);
  assert.equal(input.length, 200, 'the long tail was cut');
  assert.ok(!input.includes(secret), 'the secret is never logged');
});
