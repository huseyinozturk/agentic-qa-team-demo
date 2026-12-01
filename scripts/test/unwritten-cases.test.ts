// Every ready case needs a spec with a test or a real reason. Temporary folders only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unwrittenCases } from '../unwritten-cases.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'unwritten-'));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
const put = (f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(DIR, f)), { recursive: true }); fs.writeFileSync(path.join(DIR, f), text); };
const cli = () => spawnSync('node', ['scripts/unwritten-cases.ts', DIR], { cwd: ROOT, encoding: 'utf8' });

test('a spec without a test, a missing row and a budget reason all leave a case open', () => {
  assert.equal(cli().status, 2, 'no cases is an error, never "nothing left out"');
  const ids = [1, 2, 3, 4, 5, 6, 7].map((n) => `cart-00${n}`);
  put('docs/cases/cart.md', ids.map((id) => `## ${id}: T\ntype: api | status: ${id === 'cart-007' ? 'blocked' : 'ready'}\n\n1. Do it. Source: PRD §1.1\n`).join('\n'));
  assert.deepEqual(unwrittenCases(DIR), ids.slice(0, 6), 'without specs and a report every ready case is open');
  put('e2e/web/cart-001-a.spec.ts', "// case: cart-001\nimport { test } from '@playwright/test';\ntest('a', async () => {});\n");
  put('e2e/web/cart-002-b.spec.ts', "// case: cart-002\n// test('later', async () => {});\nexport {};\n");
  put('docs/qa-team/automation/2026-03-16-web.md', [
    '| Case | Spec | State | Evidence |', '|---|---|---|---|',
    '| cart-003 | - | not automated | step 2 needs a feed of an exact age; no helper |',
    '| cart-004 | - | not automated | does not fit the budget of this run |',
    '| cart-005 | - | not automated | - |',
    '| cart-006 | `e2e/web/cart-006.spec.ts` | verified | 1 passed |',
  ].join('\n'));
  assert.deepEqual(unwrittenCases(DIR), ['cart-002', 'cart-004', 'cart-005', 'cart-006']);
  const r = cli();
  assert.deepEqual([r.status, r.stdout.trim().split('\n').length], [1, 4]);
  for (const id of ['cart-002', 'cart-004', 'cart-005', 'cart-006']) put(`e2e/web/${id}.spec.ts`, `// case: ${id}\ntest('x', async () => {});\n`);
  assert.deepEqual([cli().status, cli().stdout], [0, '']);
});
