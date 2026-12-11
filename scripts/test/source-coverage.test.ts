// Source coverage: nothing in the sources is dropped, the table says what ran,
// the pack holds only what it may, and `check` refuses an incomplete or
// invented answer. Temporary folders only; no model.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkAnswer, loadCases, packText, snapshot, table, unquoted, writePack } from '../source-coverage.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'source-coverage-'));
after(() => fs.rmSync(WORK, { recursive: true, force: true }));

const put = (rel: string, text: string) => {
  const f = path.join(WORK, 'ws', rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const rec = (caseId: string, batchId: string, ok = true) => JSON.stringify({ caseId, batchId, suite: 'regression', mode: 'live', ok });

put('inputs/docs/prd.md', `# PRD
Owner: Product

### §1 Cart

§1.1 A cart holds at most 10 units. An empty cart
shows a message.
§1.2 The total is rounded.
A line without an id.
`);
put('inputs/docs/api-spec.md', '§1.1 Only for setup.\n§1.10 Never cited.\n');
put('inputs/designs/cart.md', '# Design: Cart\nScreen id: cart\n\n## Elements\n- `line-${productId}`: one line\n- `badge`: the units\n\n## Behaviour\nD1 The badge is red.\n');
put('inputs/tracker/all-tickets.json', JSON.stringify({
  tickets: [
    { key: 'T-1', summary: 'Cart', status: 'in progress', sprint: 'S1', description: 'Background', acceptance_criteria: ['AC1: ten is fine'], comments: [{ body: 'COMMENT-TEXT' }] },
    { key: 'T-2', summary: 'Later', status: 'to-do', sprint: null, acceptance_criteria: ['AC1: later', 'AC2: much later'] },
  ],
}));
put('work/strategy.json', JSON.stringify({ groups: [{ inputs: ['PRD §1.1'] }], excluded: [{ input: 'T-2', why: 'backlog' }, { input: 'API §1.1', why: 'setup' }] }));
put('docs/cases/cart.md', `# Cases
## cart-001: Limit
type: regression | status: ready

1. Add 10 units: [ui: line-\${id}] shows 10. Source: PRD §1.1, T-1 AC1
2. Add one more: an error. Source: PRD §1.1
## cart-002: Total
type: regression | status: ready

1. Read the total. Source: PRD §1.2, PRD §1.1
`);
put('docs/cases/clarifications.md', '# Clarifications\n');
// an older batch ran cart-002; only the last batch counts
put('results/runs.jsonl', [rec('cart-002', '20260101T000000Z_x'), rec('cart-001', '20260102T000000Z_x')].join('\n') + '\n');
put('expected.yaml', 'ANSWER-KEY');

const DIR = path.join(WORK, 'ws');
const s = snapshot(DIR, 'demo');

test('every line of the sources is in a unit, also the ones without an id', () => {
  assert.deepEqual(s.units.map((u) => u.id), [
    'PRD §1.1', 'PRD §1.2', 'API §1.1', 'API §1.10', 'DESIGN cart element line-${productId}', 'DESIGN cart element badge', 'DESIGN cart D1',
    'T-1 AC1', 'T-2 AC1', 'T-2 AC2',
  ]);
  assert.equal(s.units[0].text, 'A cart holds at most 10 units. An empty cart shows a message.', 'a wrapped line stays in its unit');
  assert.equal(s.units[1].text, 'The total is rounded. A line without an id.', 'a plain line after a unit belongs to it');
  put('inputs/docs/zz-extra.md', '# Extra\n\nA rule without an id.\n- a list item\n');
  assert.deepEqual(snapshot(DIR, 'demo').units.filter((u) => u.source === 'DOC zz-extra').map((u) => [u.id, u.text]), [
    ['DOC zz-extra line 3', 'A rule without an id.'], ['DOC zz-extra line 4', '- a list item'],
  ]);
  fs.rmSync(path.join(DIR, 'inputs/docs/zz-extra.md'));
});

test('a case or a step that cannot be read is an error, never skipped', () => {
  for (const [text, want] of [
    ['## No id here\n1. x\n', /cannot be checked/],
    ['## any-id: no steps\n- x\n', /no numbered steps/],
    ['## any-id: twice\n1. x\n1. y\n', /step number twice/],
    ['## cart-001: again\n1. x\n', /defined twice/],
  ] as const) {
    put('docs/cases/extra.md', text);
    assert.throws(() => snapshot(DIR, 'demo'), want);
  }
  put('docs/cases/extra.md', '## any-id: fine\n1. x\n');
  assert.equal(snapshot(DIR, 'demo').cases.at(-1)?.steps[0].id, 'any-id.1');
  fs.rmSync(path.join(DIR, 'docs/cases/extra.md'));
});

test('the table: what ran, what did not, and what the Lead left out', () => {
  assert.deepEqual(table(s).map((r) => [r.id, r.state, r.cases.length]), [
    ['PRD §1.1', 'partly run', 2], ['PRD §1.2', 'not run', 1],
    ['API §1.1', 'left out', 0], ['API §1.10', 'no case', 0],
    ['DESIGN cart element line-${productId}', 'run', 1], ['DESIGN cart element badge', 'no case', 0], ['DESIGN cart D1', 'no case', 0],
    ['T-1 AC1', 'run', 1], ['T-2 AC1', 'left out', 0],
    ['T-2 AC2', 'left out', 0], // the proposal leaves the whole ticket out
  ]);
  assert.equal(table({ ...s, runs: { 'cart-001': false } })[0].state, 'failed');
});

test('the owner\'s approved or edited strategy in the Decision Inbox wins over the proposal', () => {
  const ctrl = path.join(WORK, 'ws.control');
  const inbox = path.join(ctrl, 'decisions.json');
  const write = (status: string) => fs.writeFileSync(inbox, JSON.stringify({ version: 2, items: [{
    id: 'dec-strategy', stage: 'strategy', kind: 'strategy', status,
    payload: { groups: [{ inputs: ['PRD §1.1', 'T-2 AC2'] }], excluded: [{ input: 'T-2', why: 'backlog' }, { input: 'API §1.1', why: 'setup' }] },
  }] }));
  const states = () => Object.fromEntries(table(snapshot(DIR, 'demo')).map((r) => [r.id, r.state]));
  fs.mkdirSync(ctrl, { recursive: true });
  try {
    write('edited');
    assert.equal(states()['T-2 AC2'], 'no case', 'the owner put T-2 AC2 in a group, whatever the proposal left out');
    assert.equal(states()['T-2 AC1'], 'left out');
    write('pending');
    assert.equal(states()['T-2 AC2'], 'left out', 'an undecided strategy does not override the proposal');
  } finally {
    fs.rmSync(inbox, { force: true });
  }
  assert.ok(!fs.existsSync(inbox), 'reading the strategy never creates an inbox');
  assert.equal(states()['T-2 AC2'], 'left out');
  assert.ok(!fs.existsSync(inbox), 'reading the strategy never creates an inbox');
});

test('the pack is complete, stable and holds no comment, run result or answer key', () => {
  const text = packText(s, DIR);
  for (const u of s.units) assert.ok(text.includes(`- [${u.id}] ${u.text}`), u.id);
  for (const c of s.cases) for (const x of c.steps) assert.ok(text.includes(`- [${x.id}] ${x.text}`), x.id);
  assert.match(text, new RegExp(`"pack_id": "${s.packId}"`));
  assert.match(text, /- \[T-2 AC1\] backlog/);
  assert.doesNotMatch(text, /COMMENT-TEXT|ANSWER-KEY|<PACK_ID>|partly run/);
  const a = writePack(DIR, 'demo', path.join(WORK, 'out'));
  assert.equal(writePack(DIR, 'demo', path.join(WORK, 'out')).pack, a.pack);
  assert.deepEqual(JSON.parse(fs.readFileSync(a.snapshot, 'utf8')), s);
});

type R = Record<string, unknown>;
const rule = (quote: unknown, status: string, checked_by: unknown = [], gap = status === 'covered' ? '' : 'why'): R => ({ rule: 'a rule', quote, status, checked_by, gap });
const answer = (): { pack_id: string; model: string; units: { id: string; rules: R[] }[]; step_problems: R[]; source_problems: R[] } => ({
  pack_id: s.packId, model: 'm', step_problems: [{ step: 'cart-001.2', problem: 'vague' }], source_problems: [{ units: ['PRD §1.2'], problem: 'how?' }],
  units: s.units.map((u) => ({ id: u.id, rules: [rule(u.text, s.leftOut[u.id] ? 'out_of_scope' : 'missing')] })),
});
const PRD11 = [
  rule('A cart holds at most 10 units.', 'covered', [['cart-001.1', 'cart-001.2']]),
  rule(['An empty cart', 'shows a message'], 'covered', [['cart-002.1']]),
];

test('a complete answer passes; the run comes from our records, not from the model', () => {
  const a = answer();
  a.units[0].rules = PRD11;
  const c = checkAnswer(s, JSON.stringify(a));
  assert.deepEqual(c.problems, []);
  assert.deepEqual(c.counts, { 'covered, passed': 1, 'covered, not run': 1, missing: 6, out_of_scope: 3 });
  assert.equal(c.gaps.length, 7);
  assert.equal(c.states['PRD §1.1'], '2 covered');
  assert.deepEqual([c.stepProblems.length, c.sourceProblems.length], [1, 1]);
  // alternatives: one that ran is enough; steps of one alternative are all needed
  a.units[0].rules = [rule(s.units[0].text, 'covered', [['cart-002.1'], ['cart-001.1']])];
  assert.equal(checkAnswer(s, JSON.stringify(a)).counts['covered, passed'], 1);
  a.units[0].rules = [rule(s.units[0].text, 'covered', [['cart-002.1', 'cart-001.1']])];
  assert.equal(checkAnswer(s, JSON.stringify(a)).counts['covered, not run'], 1);
  assert.equal(checkAnswer({ ...s, runs: { 'cart-001': false, 'cart-002': true } }, JSON.stringify(a)).counts['covered, failed'], 1);
});

test('quotes that cannot show a missing rule are listed, also when the format is fine', () => {
  const a = answer();
  a.units[0].rules = PRD11; // each rule quotes its own words
  assert.deepEqual(checkAnswer(s, JSON.stringify(a)).weak, []);
  a.units[0].rules = [rule(s.units[0].text, 'missing'), PRD11[0]]; // the empty cart has no rule of its own
  const c = checkAnswer(s, JSON.stringify(a));
  assert.deepEqual([c.problems, c.weak], [[], ['PRD §1.1: 1 of 2 rules quote the whole unit']]);
  const long = { ...s, units: s.units.map((u, i) => (i ? u : { ...u, text: `${u.text} It also has a limit for every single customer.` })) };
  a.units[0].rules = [rule(long.units[0].text, 'missing')];
  assert.deepEqual(checkAnswer(long, JSON.stringify(a)).weak, ['PRD §1.1: one rule for 22 words']);
});

test('a saved chat answer in several blocks is read as one', () => {
  const a = answer();
  const part = (units: unknown[]) => '```json\n' + JSON.stringify({ pack_id: s.packId, units }) + '\n```\n';
  assert.deepEqual(checkAnswer(s, `Summary\n${part(a.units.slice(0, 4))}continue\n${part(a.units.slice(4))}`).problems, []);
  assert.throws(() => checkAnswer(s, 'all good!'), /no JSON/);
  assert.throws(() => checkAnswer(s, '```json\n{"units": [\n```\n'), /block 1 cannot be read/);
});

test('skipped, shortened and invented parts are refused', () => {
  const cases: [string, (a: ReturnType<typeof answer>) => void, RegExp][] = [
    ['another pack', (a) => { a.pack_id = 'other'; }, /wrong pack_id/],
    ['a skipped unit', (a) => { a.units.pop(); }, /T-2 AC2: not answered/],
    ['a unit twice', (a) => { a.units.push(a.units[0]); }, /PRD §1\.1: answered twice/],
    ['an invented unit', (a) => { a.units.push({ id: 'PRD §9.9', rules: [] }); }, /PRD §9\.9: no such unit/],
    ['no rules', (a) => { a.units[0].rules = []; }, /PRD §1\.1: no rules/],
    ['a rule left out', (a) => { a.units[0].rules = [PRD11[0]]; }, /no rule quotes these words: empty cart shows message/],
    ['an invented quote', (a) => { a.units[0].rules = [rule('A cart holds 11 units', 'missing')]; }, /the quote is not in the unit/],
    ['an invented step', (a) => { a.units[0].rules = [rule(s.units[0].text, 'covered', [['cart-009.1']])]; }, /no such step: cart-009\.1/],
    ['covered without a step', (a) => { a.units[0].rules = [rule(s.units[0].text, 'covered')]; }, /covered needs steps/],
    ['an empty alternative', (a) => { a.units[0].rules = [rule(s.units[0].text, 'covered', [[]])]; }, /non-empty lists/],
    ['missing with a step', (a) => { a.units[0].rules = [rule(s.units[0].text, 'missing', [['cart-001.1']])]; }, /missing cannot have steps/],
    ['no reason', (a) => { a.units[0].rules = [rule(s.units[0].text, 'missing', [], '')]; }, /needs a reason/],
    ['a wrong status', (a) => { a.units[0].rules = [rule(s.units[0].text, 'ok')]; }, /unknown status "ok"/],
    ['out of scope on its own', (a) => { a.units[0].rules = [rule(s.units[0].text, 'out_of_scope')]; }, /did not leave this unit out/],
    ['a problem with an invented step', (a) => { a.step_problems = [{ step: 'x.1', problem: 'bad' }]; }, /needs an existing step/],
  ];
  for (const [name, change, want] of cases) {
    const a = answer();
    change(a);
    assert.match(checkAnswer(s, JSON.stringify(a)).problems.join('\n'), want, name);
  }
  assert.deepEqual(unquoted('Never add the 8.25 percent', ['add the']), ['Never', '8', '25', 'percent']);
});

test('the command checks two answers and lists where they differ', () => {
  const snap = writePack(DIR, 'demo', path.join(WORK, 'out')).snapshot;
  const one = path.join(WORK, 'one.json');
  const two = path.join(WORK, 'two.json');
  const b = answer();
  b.units[0].rules = PRD11;
  fs.writeFileSync(one, JSON.stringify(answer()));
  fs.writeFileSync(two, JSON.stringify(b));
  const run = (...args: string[]) => spawnSync('node', ['scripts/source-coverage.ts', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, QA_WORKSPACE: path.join(WORK, 'none') } });
  const ok = run('check', snap, one, two);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /differ on 1 of 10 units[\s\S]*\[PRD §1\.1\] one\.json: 1 missing \/ two\.json: 2 covered/);
  fs.writeFileSync(two, JSON.stringify({ ...b, units: [] }));
  const bad = run('check', snap, one, two);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /NOT ACCEPTED: 10 problems/);
  assert.equal(run('check', snap).status, 2);
  assert.equal(run('table').status, 2, 'table needs --workspace DIR');
  fs.mkdirSync(path.join(WORK, 'ws.control'), { recursive: true });
  fs.writeFileSync(path.join(WORK, 'ws.control/meta.json'), JSON.stringify({ scenario: 'demo' }));
  const tableOut = run('table', '--workspace', DIR);
  assert.equal(tableOut.status, 0, tableOut.stderr);
  assert.match(tableOut.stdout, /source \| units \|/);
  assert.equal(run('table', '--workspace', path.join(WORK, 'none')).stderr.includes('no v2 workspace'), true);
  assert.equal(run('table', '--workspace', '--out', DIR).status, 2, 'a flag name is never the workspace');
  assert.equal(run('table', '--workspace', DIR, '--out', path.join(WORK, 'x')).status, 2, 'table takes no --out');
  assert.equal(run('pack', '--workspace', DIR, 'extra').status, 2, 'no stray arguments');
  const packOut = path.join(WORK, 'pack-out');
  const packed = run('pack', '--workspace', DIR, '--out', packOut);
  assert.equal(packed.status, 0, packed.stderr);
  assert.match(packed.stdout, /give this file to the other model: .*coverage-demo-[0-9a-f]{12}/);
  assert.ok(fs.readdirSync(packOut).some((f) => f.endsWith('.snapshot.json')), packed.stdout);
});

test('loadCases supports v2 work/cases/*.json and v2 bundle cases/*.md without mangling item citations', () => {
  const v2ws = path.join(WORK, 'v2-ws');
  fs.mkdirSync(path.join(v2ws, 'work/cases'), { recursive: true });
  fs.writeFileSync(
    path.join(v2ws, 'work/cases/cart.json'),
    JSON.stringify({
      schema_version: 2,
      area: 'cart',
      cases: [
        {
          id: 'cart-001',
          title: 'Limit',
          type: 'web',
          suite: 'regression',
          group: 'g-cart',
          tickets: ['T-1'],
          status: 'ready',
          steps: [
            {
              action: 'Add 10 units',
              expected: 'shows 10',
              sources: ['PRD §1.1'],
              ui_testids: ['line-${productId}'],
              items: [
                { id: 'cart-001.1.a', kind: 'expectation', text: 'qty is 10', source: 'T-1 AC1' },
                { id: 'cart-001.1.b', kind: 'expectation', text: 'duplicate source stays unique', source: 'PRD §1.1' },
              ],
            },
          ],
        },
      ],
    }),
  );
  const fromJson = loadCases(v2ws);
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].id, 'cart-001');
  assert.match(fromJson[0].steps[0].text, /\[ui: line-\$\{productId\}\]/);
  assert.deepEqual(fromJson[0].steps[0].cites, ['PRD §1.1', 'T-1 AC1']);

  const v2bundle = path.join(WORK, 'v2-bundle');
  fs.mkdirSync(path.join(v2bundle, 'cases'), { recursive: true });
  fs.writeFileSync(
    path.join(v2bundle, 'cases/cart.md'),
    [
      '# Cases: cart',
      '',
      '## cart-001: Limit',
      'type: web | suite: regression | tickets: T-1 | status: ready',
      '',
      '1. [ui: line-${productId}] Add 10 units -> Expect: shows 10. Source: PRD §1.1, PRD §1.2',
      '   - [cart-001.1.a] (expectation) qty is 10. Source: T-1 AC1',
      '   - [cart-001.1.b] (expectation) stays deduplicated. Source: PRD §1.1',
      '',
    ].join('\n'),
  );
  const fromBundle = loadCases(v2bundle);
  assert.equal(fromBundle.length, 1);
  assert.deepEqual(fromBundle[0].steps[0].cites, ['PRD §1.1', 'PRD §1.2', 'T-1 AC1']);
});
