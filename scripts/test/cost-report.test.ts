// Tests for scripts/cost-report.ts (phase 6C): the exact sums per role and
// total, the basis (billed / api-equivalent / mixed), the old 8-column header,
// and the missing-file exit. No model, no stack, no ports.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-report-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const NEW_HEAD = 'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask\tcache_read_tokens\tcache_creation_tokens\tduration_ms\tturns\tauth';

const report = (tsv: string, json = false) => {
  const r = spawnSync('node', ['scripts/cost-report.ts', ...(tsv ? ['--tsv', tsv] : []), ...(json ? ['--json'] : [])], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
};

test('exact sums per role and total, and the basis of each shape of file', () => {
  // a mixed file: two api rows for one role, one subscription row for another
  const tsv = path.join(tmp(), 'cost.tsv');
  fs.writeFileSync(
    tsv,
    [
      NEW_HEAD,
      '2026-03-16\twatcher\tsonnet\tlive\t1000\t100\t0.1000\tt-1\t50\t25\t1234\t3\tapi',
      '2026-03-17\twatcher\tsonnet\tlive\t2000\t200\t0.2000\tt-2\t0\t0\t2000\t2\tapi',
      '2026-03-18\tanalyst\topus\tlive\t3000\t300\t0.3000\tt-3\t10\t5\t60000\t7\tsubscription',
    ].join('\n') + '\n',
  );

  const table = report(tsv);
  assert.equal(table.status, 0, table.err);
  assert.match(table.out, /basis: mixed \(some rows billed, some api-equivalent\)/);
  assert.match(table.out, /total\s+3\s+6000\s+600/);

  const json = JSON.parse(report(tsv, true).out);
  assert.equal(json.basis, 'mixed');
  assert.deepEqual(json.roles.watcher, {
    runs: 2, input_tokens: 3000, output_tokens: 300, cache_read_tokens: 50, cache_creation_tokens: 25, usd: 0.3, duration_ms: 3234, turns: 5,
  });
  assert.deepEqual(json.roles.analyst, {
    runs: 1, input_tokens: 3000, output_tokens: 300, cache_read_tokens: 10, cache_creation_tokens: 5, usd: 0.3, duration_ms: 60000, turns: 7,
  });
  assert.deepEqual(json.total, {
    runs: 3, input_tokens: 6000, output_tokens: 600, cache_read_tokens: 60, cache_creation_tokens: 30, usd: 0.6, duration_ms: 63234, turns: 12,
  });

  // every row subscription -> api-equivalent
  const sub = path.join(tmp(), 'sub.tsv');
  fs.writeFileSync(sub, [NEW_HEAD, '2026-03-16\tqa-lead\topus\tlive\t1\t1\t0.0100\tt\t0\t0\t10\t1\tsubscription'].join('\n') + '\n');
  assert.equal(JSON.parse(report(sub, true).out).basis, 'api-equivalent');
  assert.match(report(sub).out, /basis: api-equivalent \(nothing is billed per token, the usage counts against the plan limits\)/);

  // every row api -> billed
  const api = path.join(tmp(), 'api.tsv');
  fs.writeFileSync(api, [NEW_HEAD, '2026-03-16\tqa-lead\topus\tlive\t1\t1\t0.0100\tt\t0\t0\t10\t1\tapi'].join('\n') + '\n');
  assert.equal(JSON.parse(report(api, true).out).basis, 'billed');
});

test('the old 8-column header still parses: no auth cell means billed, the new columns count as 0', () => {
  const old = path.join(tmp(), 'old.tsv');
  fs.writeFileSync(
    old,
    [
      'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask',
      '2026-03-01\twatcher\tsonnet\trecorded\t10\t1\t0.0100\told-1',
      '2026-03-02\tanalyst\topus\trecorded\t20\t2\t0.0200\told-2',
    ].join('\n') + '\n',
  );
  const json = JSON.parse(report(old, true).out);
  assert.equal(json.basis, 'billed', 'old rows without an auth cell count as api');
  assert.deepEqual(json.total, {
    runs: 2, input_tokens: 30, output_tokens: 3, cache_read_tokens: 0, cache_creation_tokens: 0, usd: 0.03, duration_ms: 0, turns: 0,
  });
  assert.equal(report(old).status, 0);
});

test('a missing file is exit 1 with a message; unknown flags are exit 2', () => {
  const r = report(path.join(tmp(), 'nope.tsv'));
  assert.equal(r.status, 1);
  assert.match(r.err, /no cost log at/);
  const bad = spawnSync('node', ['scripts/cost-report.ts', 'positional'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  assert.equal(bad.status, 2);
});
