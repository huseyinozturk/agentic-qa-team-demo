// The case answer key: the real key fits today's documents and never reaches a
// team, and the check catches each kind of mistake. Temporary folders only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SCENARIO, checkKey, compare, compareText, loadKey, scenarioUnits, viewText, type Section } from '../answer-key.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-key-test-'));
after(() => fs.rmSync(WORK, { recursive: true, force: true }));

const units = new Map([
  ['API §1.1', 'An empty cart is refused. Declined and late payments keep the cart.'],
  ['PRD §1.1', 'The cart is kept after a declined payment. It is fast.'],
  ['PRD §1.2', 'Later.'],
]);
const key = (): Section[] => [
  {
    file: 'api.yaml', section: 'API', scenario: SCENARIO, status: 'draft',
    statements: [{ id: 'API §1.1', parts: [
      { text: 'An empty cart is refused.', rules: ['API §1.1-R1'] },
      { text: 'Declined and late payments keep the cart.', rules: ['API §1.1-R2'] },
    ] }],
    rules: [
      { id: 'API §1.1-R1', when: 'the cart is empty', then: 'it is refused' },
      { id: 'API §1.1-R2', when: 'the payment is not approved', then: 'the cart is kept', each: ['declined', 'late'], also: [{ source: 'PRD §1.1', quotes: ['The cart is kept', 'a declined payment'] }] },
    ],
    cases: [{ id: 'key-1', title: 'All', setup: 'A cart', needs: ['a slow provider'], steps: [
      { do: 'pay', expect: 'refused', checks: ['API §1.1-R1'] },
      { do: 'pay', expect: 'kept', checks: ['API §1.1-R2/declined', 'API §1.1-R2/late'] },
    ] }],
    not_here: [{ source: 'PRD §1.2', quote: 'Later', why: 'another section' }],
  },
  {
    file: 'prd.yaml', section: 'PRD', scenario: SCENARIO, status: 'draft',
    statements: [{ id: 'PRD §1.1', parts: [
      { text: 'The cart is kept after a declined payment.', rules: ['API §1.1-R2'] },
      { text: 'It is fast.', open: 'How fast?' },
    ] }],
    rules: [], cases: [], open_decisions: ['Who decides?'],
  },
];

test('a sound key: no problems, and what is open or not started stays visible', () => {
  const r = checkKey(key(), units);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.open, ['PRD §1.1, "It is fast.": How fast?', 'PRD: Who decides?']);
  assert.deepEqual([r.done, r.notStarted], [2, ['PRD §1.2']]);
  assert.deepEqual([...r.targets], [['API §1.1-R1', ['key-1.1']], ['API §1.1-R2/declined', ['key-1.2']], ['API §1.1-R2/late', ['key-1.2']]]);
});

test('each kind of mistake is caught by its own message', () => {
  const mistakes: [string, (k: Section[]) => void, RegExp][] = [
    ['a part left out', (k) => { k[1].statements[0].parts.pop(); }, /PRD §1\.1: the parts are not the whole text/],
    ['a changed word', (k) => { k[0].statements[0].parts[0].text = 'An empty cart is allowed.'; }, /API §1\.1: the parts are not the whole text/],
    ['a part with nothing', (k) => { delete k[1].statements[0].parts[1].open; }, /needs exactly one of/],
    ['a part with two answers', (k) => { k[1].statements[0].parts[1].no_rule = 'x'; }, /needs exactly one of/],
    ['an unknown statement', (k) => { k[0].statements[0].id = 'API §9.9'; }, /API §9\.9: no such statement in the sources/],
    ['a statement twice', (k) => { k[1].statements.push(k[0].statements[0]); }, /API §1\.1: split twice/],
    ['an unknown rule in a part', (k) => { k[0].statements[0].parts[0].rules!.push('API §1.1-R9'); }, /no such rule: API §1\.1-R9/],
    ['a rule no part names', (k) => { k[0].statements[0].parts[0].rules = ['API §1.1-R2']; }, /API §1\.1-R1: no part of its statement names it/],
    ['a borrowed rule without a link', (k) => { k[1].statements[0].parts[0].rules!.push('API §1.1-R1'); }, /API §1\.1-R1 belongs to another statement/],
    ['a link the other statement does not return', (k) => { k[1].statements[0].parts[0] = { text: k[1].statements[0].parts[0].text, no_rule: 'x' }; }, /API §1\.1-R2: PRD §1\.1 is split, but none/],
    ['an invented quote', (k) => { k[0].rules[1].also![0].quotes = ['The cart is gone']; }, /API §1\.1-R2: not in PRD §1\.1: "The cart is gone"/],
    ['a link without a quote', (k) => { k[0].rules[1].also![0].quotes = []; }, /API §1\.1-R2: no quote from PRD §1\.1/],
    ['a rule twice', (k) => { k[0].rules.push(k[0].rules[0]); }, /API §1\.1-R1: defined twice/],
    ['a rule without a result', (k) => { k[0].rules[0].then = ''; }, /API §1\.1-R1: needs when and then/],
    ['a value twice', (k) => { k[0].rules[1].each = ['late', 'late']; }, /each needs different values/],
    ['a rule without a step', (k) => { k[0].cases[0].steps.shift(); }, /API §1\.1-R1: no step checks it/],
    ['one value without a step', (k) => { k[0].cases[0].steps[1].checks.pop(); }, /API §1\.1-R2\/late: no step checks it/],
    ['a step for all values at once', (k) => { k[0].cases[0].steps[1].checks = ['API §1.1-R2']; }, /no such rule or value: API §1\.1-R2/],
    ['a step without a result', (k) => { k[0].cases[0].steps[0].expect = ' '; }, /key-1\.1: needs do, expect and checks/],
    ['a case twice', (k) => { k[0].cases.push(k[0].cases[0]); }, /key-1: defined twice/],
    ['a misspelled field', (k) => { (k[0].cases[0] as unknown as Record<string, unknown>).need = []; }, /key-1: unknown field "need"/],
    ['a note that is out of date', (k) => { k[0].not_here![0] = { source: 'PRD §1.1', quote: 'It is fast', why: 'x' }; }, /PRD §1\.1 is split now, remove the note/],
    ['another scenario', (k) => { k[1].scenario = 'other'; }, /prd\.yaml: the scenario is "other"/],
  ];
  for (const [name, change, want] of mistakes) {
    const k = structuredClone(key());
    change(k);
    assert.match(checkKey(k, units).problems.join('\n'), want, name);
  }
});

test('the view shows every part, rule, value, step and open question', () => {
  const r = checkKey(key(), units);
  const [api, prd] = key().map((s) => viewText(s, r));
  assert.match(api, /\| R2 \| the payment is not approved \| the cart is kept \| PRD §1\.1 \| declined: key-1\.2<br>late: key-1\.2 \|/);
  assert.match(api, /Missing in the test environment:\*\*\n\n- a slow provider/);
  assert.match(prd, /\| The cart is kept after a declined payment\. \| API §1\.1-R2 \|/);
  assert.match(prd, /\*\*OPEN:\*\* How fast\?[\s\S]*- Who decides\?/);
});

test('the real key fits the documents a team gets, and no team gets the key', () => {
  const real = loadKey(path.join(ROOT, 'answer-key', SCENARIO));
  assert.deepEqual(checkKey(real, scenarioUnits(SCENARIO)).problems, []);

  const arena = path.join(WORK, 'arena');
  const built = spawnSync('node', ['scripts/arena.ts', 'build', '--scenario', SCENARIO, '--out', arena], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const ws = path.join(WORK, 'ws');
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', SCENARIO], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, QA_WORKSPACE: ws, MOCK_STATE_DIR: path.join(WORK, 'state') },
  });
  assert.equal(init.status, 0, init.stderr);
  const marks = [...real.flatMap((s) => s.cases.map((c) => c.id)), ...real.flatMap((s) => s.rules.map((x) => x.id)), 'answer-key/'];
  for (const dir of [arena, ws]) {
    const files = (fs.readdirSync(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
    assert.ok(files.some((f) => f.endsWith('api-spec.md')), 'the documents are there');
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      for (const m of marks) assert.ok(!text.includes(m), `${path.relative(dir, f)} holds "${m}"`);
    }
  }
});

test('the command: usage, and the view outside the repository', () => {
  const run = (...args: string[]) => spawnSync('node', ['scripts/answer-key.ts', ...args], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run().status, 2);
  assert.equal(run('view', '--out').status, 2);
  const out = path.join(WORK, 'view');
  const r = run('view', '--out', out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /NO PROBLEMS[\s\S]*statements split: \d+ of \d+/);
  assert.equal(fs.readdirSync(out).length, loadKey(path.join(ROOT, 'answer-key', SCENARIO)).length);
});

test('compare: links by citation, also through the same rule elsewhere, and lists what nothing cites', () => {
  const step = (id: string, ...cites: string[]) => ({ id, text: `text of ${id}`, cites });
  const cases = [{ id: 'cart-001', title: 'T', head: '', steps: [step('cart-001.1', 'PRD §1.1'), step('cart-001.2', 'PRD §9.9', 'PRD §1.1')] }];
  const c = compare(key(), units, cases);
  assert.deepEqual(c.unlinked, ['API §1.1', 'PRD §1.2']);
  assert.deepEqual(c.unknown, ['cart-001.2: PRD §9.9']);
  assert.deepEqual(c.rules, [
    { target: 'API §1.1-R1', steps: [] },
    { target: 'API §1.1-R2/declined', steps: ['cart-001.1', 'cart-001.2'] },
    { target: 'API §1.1-R2/late', steps: ['cart-001.1', 'cart-001.2'] },
  ]);
  // an element of a design is linked by its test id
  const line = new Map([['DESIGN cart element line-${id}', 'a line'], ['DESIGN cart element other', 'x']]);
  const ui = [{ ...cases[0], steps: [{ id: 'cart-001.1', text: 'see [ui: line-${productId}]', cites: [] }] }];
  assert.deepEqual(compare([], line, ui).unlinked, ['DESIGN cart element other']);
  const named = (id: string) => [{ ...cases[0], steps: [{ id: 'cart-001.1', text: `see [ui: ${id}]`, cites: [] }] }];
  assert.deepEqual(compare([], line, named('line-p-1003')).unlinked, ['DESIGN cart element other'], 'a real product id is a dynamic id too');
  assert.equal(compare([], line, named('line-qty-p-1003')).unlinked.length, 2, 'but never of another element');
  const [missing, linked] = compareText(key(), units, cases, c).split('## Rules whose linked steps');
  assert.match(missing, /### API §1\.1-R1\n/);
  assert.match(linked, /### API §1\.1-R2\/late\n[^#]*Linked steps: cart-001\.1, cart-001\.2\n[^]*- cart-001\.1: text of cart-001\.1/);
});

test('compare CLI works directly on a v2 workspace with work/cases/*.json', () => {
  const v2ws = path.join(WORK, 'v2-compare-ws');
  fs.mkdirSync(path.join(v2ws, 'work/cases'), { recursive: true });
  fs.writeFileSync(
    path.join(v2ws, 'work/cases/cart.json'),
    JSON.stringify({
      schema_version: 2,
      area: 'cart',
      cases: [
        {
          id: 'cart-001',
          title: 'Cart rule check',
          type: 'web',
          suite: 'regression',
          group: 'g-cart',
          tickets: [],
          status: 'ready',
          steps: [
            {
              action: 'Add item to cart',
              expected: 'Cart updates',
              sources: ['PRD §1.1'],
              items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'item visible', source: 'PRD §1.1' }],
            },
          ],
        },
      ],
    }),
  );
  const out = path.join(WORK, 'v2-compare.md');
  const r = spawnSync('node', ['scripts/answer-key.ts', 'compare', v2ws, '--out', out], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /citations that are no statement: 0/);
  assert.ok(fs.existsSync(out));
});
