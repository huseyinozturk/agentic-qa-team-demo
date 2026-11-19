// Tests for control/sources.ts: base design parsing, sources check, overlay
// replace/add, deterministic output, bad overlay file types, path escapes,
// duplicate ids, and the Planted marker.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseDesign, checkDesign, checkDocIds, knownTestIds, sourcesCheck, sourcesEffective } from '../sources.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sources-test-'));
tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', ['control/cli.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60000 });

const DESIGN = (screen: string) => `# Design: ${screen}
Screen id: ${screen}
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- \`search-input\`: the search field
- \`product-list\`: the list
- \`page-next-button\`: next page
- \`page-indicator-text\`: page indicator

## Behaviour
D1 one
D2 two
D3 three
`;

// a small base tree for the effective tests
function baseTree(dir: string): void {
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'designs'), { recursive: true });
  for (const d of ['prd.md', 'api-spec.md', 'design-notes.md']) {
    fs.writeFileSync(path.join(dir, 'docs', d), `# ${d}\n\nOwner: a fake role.\n\n### §1 Basics\n\n§1.1 One.\n§1.2 Two.\n`);
  }
  for (const s of ['sign-in', 'catalog', 'product', 'cart', 'checkout', 'order', 'order-tracking']) {
    fs.writeFileSync(path.join(dir, 'designs', `${s}.md`), DESIGN(s));
  }
}

function scenarioTree(dir: string, name: string, yaml: string, overlays: Record<string, string> = {}): void {
  fs.mkdirSync(path.join(dir, name, 'overlays', 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, name, 'overlays', 'designs'), { recursive: true });
  fs.writeFileSync(path.join(dir, name, 'scenario.yaml'), yaml);
  for (const [rel, content] of Object.entries(overlays)) {
    const p = path.join(dir, name, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}

const SCENARIO = (name: string) => `name: ${name}
description: t
clock: "2026-03-16T08:00:00Z"
backend: { modes: [], bugs: [] }
designs: overlays/designs
docs: overlays/docs
`;

test('parseDesign: elements, behaviour ids, screen id, and the Planted marker', () => {
  const doc = parseDesign('cart.md', DESIGN('cart'));
  assert.equal(doc.screenId, 'cart');
  assert.equal(doc.elements.length, 4);
  assert.deepEqual(doc.behaviourIds, ['D1', 'D2', 'D3']);
  assert.deepEqual(doc.planted, []);

  const planted = parseDesign(
    'gift.md',
    DESIGN('gift').replace('# Design: gift\n', '# Design: gift\nPlanted: missing-testids\n'),
  );
  assert.deepEqual(planted.planted, ['missing-testids']);
});

test('checkDesign: unknown testid and duplicate behaviour ids are named', () => {
  const k = knownTestIds();
  const bad = parseDesign('cart.md', DESIGN('cart').replace('D3 three', 'D2 dup'));
  const problems = checkDesign(bad, k, false);
  assert.ok(problems.some((p) => /duplicate behaviour id D2/.test(p)), problems.join('\n'));

  const unknown = parseDesign('cart.md', DESIGN('cart').replace('- `search-input`', '- `totally-made-up-id`'));
  const problems2 = checkDesign(unknown, k, false);
  assert.ok(problems2.some((p) => /testid "totally-made-up-id" is not in the app/.test(p)), problems2.join('\n'));
  // ...but a Planted design is exempt
  const marked = parseDesign('cart.md', DESIGN('cart').replace('# Design: cart\n', '# Design: cart\nPlanted: missing-testids\n').replace('- `search-input`', '- `totally-made-up-id`'));
  assert.deepEqual(checkDesign(marked, k, false), []);
});

test('checkDocIds: duplicate § ids are named with the id', () => {
  const problems = checkDocIds('docs/prd.md', '# x\n\n§1.1 One.\n§1.1 Two.\n');
  assert.deepEqual(problems, ['docs/prd.md: duplicate section id §1.1']);
  assert.deepEqual(checkDocIds('docs/prd.md', '# x\n\n§1.1 One.\n§1.2 Two.\n'), []);
});

test('knownTestIds: literals and template patterns from web and mobile', () => {
  const k = knownTestIds();
  assert.ok(k.exact.has('pay-button'), 'a literal web testid');
  assert.ok(k.exact.has('tab-home'), 'a literal mobile testid');
  assert.ok(k.patterns.some((p) => p.test('product-card-p-1003')), 'a template pattern');
  assert.ok(!k.exact.has('no-such-id') && !k.patterns.some((p) => p.test('no-such-id')));
});

test('sourcesCheck: the real base passes; a broken base names file and values', () => {
  const ok = sourcesCheck();
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.out, 'sources ok');

  const dir = tmp();
  fs.cpSync(path.join(ROOT, 'mock-tools'), dir, { recursive: true });
  const f = path.join(dir, 'designs', 'cart.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^- `([^`]+)`: .+$/m, '- `totally-made-up-id`: nothing').replace(/^D2 /m, 'D1 '));
  const bad = sourcesCheck(dir);
  const all = bad.problems.join('\n');
  assert.ok(all.includes('cart.md'), all);
  assert.ok(all.includes('totally-made-up-id'), all);
  assert.ok(all.includes('duplicate behaviour id D1'), all);
});

test('sourcesEffective: replace, add, origins, determinism, foreign files survive', () => {
  const base = tmp();
  const scen = tmp();
  baseTree(base);
  scenarioTree(scen, 'ov1', SCENARIO('ov1'), {
    'overlays/docs/prd.md': '# Changed\n\nOwner: a fake role.\n\n### §1 Basics\n\n§1.1 Changed.\n§1.2 Two.\n',
    'overlays/docs/release-notes.md': '# Release notes\n\nOwner: a fake role.\n\n### §1 Basics\n\n§1.1 Build 1.\n',
    'overlays/designs/cart.md': DESIGN('cart'),
    'overlays/designs/wishlist.md': DESIGN('wishlist'),
  });

  const outA = path.join(tmp(), 'a');
  const outB = path.join(tmp(), 'b');
  fs.mkdirSync(outA, { recursive: true });
  fs.writeFileSync(path.join(outA, 'keep-me.txt'), 'mine');
  const r1 = sourcesEffective('ov1', outA, scen, base);
  assert.deepEqual(r1.problems, []);
  const r2 = sourcesEffective('ov1', outB, scen, base);
  assert.deepEqual(r2.problems, []);

  // replace + add
  assert.match(fs.readFileSync(path.join(outA, 'docs/prd.md'), 'utf8'), /Changed/);
  assert.ok(fs.existsSync(path.join(outA, 'docs/release-notes.md')));
  assert.ok(fs.existsSync(path.join(outA, 'designs/wishlist.md')));
  assert.ok(fs.existsSync(path.join(outA, 'docs/api-spec.md')), 'a doc without an overlay stays');

  // origins in sources.json, sorted
  const m = JSON.parse(fs.readFileSync(path.join(outA, 'sources.json'), 'utf8'));
  const origin = (p: string) => m.files.find((x: any) => x.path === p)?.origin;
  assert.equal(origin('docs/prd.md'), 'overlay-replaced');
  assert.equal(origin('docs/release-notes.md'), 'overlay-added');
  assert.equal(origin('docs/api-spec.md'), 'base');
  assert.equal(origin('designs/cart.md'), 'overlay-replaced');
  assert.equal(origin('designs/wishlist.md'), 'overlay-added');
  assert.equal(origin('designs/sign-in.md'), 'base');
  const paths = m.files.map((x: any) => x.path);
  assert.deepEqual(paths, [...paths].sort());

  // determinism
  assert.equal(fs.readFileSync(path.join(outA, 'sources.json'), 'utf8'), fs.readFileSync(path.join(outB, 'sources.json'), 'utf8'));
  // foreign files survive, also on a second run
  assert.equal(fs.readFileSync(path.join(outA, 'keep-me.txt'), 'utf8'), 'mine');
  assert.deepEqual(sourcesEffective('ov1', outA, scen, base).problems, []);
  assert.equal(fs.readFileSync(path.join(outA, 'keep-me.txt'), 'utf8'), 'mine');
});

test('sourcesEffective: a scenario without overlays gives exactly the base (all origins base)', () => {
  const base = tmp();
  const scen = tmp();
  baseTree(base);
  scenarioTree(scen, 'plain', `name: plain\ndescription: t\nclock: "2026-03-16T08:00:00Z"\nbackend: { modes: [], bugs: [] }\n`);
  const out = path.join(tmp(), 'out');
  assert.deepEqual(sourcesEffective('plain', out, scen, base).problems, []);
  const m = JSON.parse(fs.readFileSync(path.join(out, 'sources.json'), 'utf8'));
  assert.equal(m.files.length, 10);
  assert.ok(m.files.every((f: any) => f.origin === 'base'));
  assert.equal(fs.readFileSync(path.join(out, 'docs/prd.md'), 'utf8'), fs.readFileSync(path.join(base, 'docs/prd.md'), 'utf8'));
});

test('scenario validation: bad overlay folders are named (missing, wrong type, subfolder, escape)', () => {
  const base = tmp();
  const scen = tmp();
  baseTree(base);
  scenarioTree(scen, 'plain', `name: plain\ndescription: t\nclock: "2026-03-16T08:00:00Z"\nbackend: { modes: [], bugs: [] }\n`);
  scenarioTree(scen, 'missing', `name: missing\ndescription: t\nclock: "2026-03-16T08:00:00Z"\nbackend: { modes: [], bugs: [] }\ndesigns: overlays/nope\ndocs: overlays/nada\n`);
  const r = cli(['scenario', 'apply', 'missing'], { SCENARIOS_DIR: scen, MOCK_TOOLS_DIR: base, MOCK_STATE_DIR: tmp() });
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /missing designs overlay: overlays\/nope/);
  assert.match(r.stdout + r.stderr, /missing docs overlay: overlays\/nada/);

  scenarioTree(scen, 'badtype', `name: badtype\ndescription: t\nclock: "2026-03-16T08:00:00Z"\nbackend: { modes: [], bugs: [] }\ndocs: overlays/docs\n`, { 'overlays/docs/notes.txt': 'not markdown' });
  const r2 = cli(['scenario', 'apply', 'badtype'], { SCENARIOS_DIR: scen, MOCK_TOOLS_DIR: base, MOCK_STATE_DIR: tmp() });
  assert.equal(r2.status, 1);
  assert.match(r2.stdout + r2.stderr, /overlay folder may only contain \.md files: notes\.txt/);

  scenarioTree(scen, 'subfolder', `name: subfolder\ndescription: t\nclock: "2026-03-16T08:00:00Z"\nbackend: { modes: [], bugs: [] }\ndesigns: overlays/designs\n`, { 'overlays/designs/nested/cart.md': DESIGN('cart') });
  const r3 = cli(['scenario', 'apply', 'subfolder'], { SCENARIOS_DIR: scen, MOCK_TOOLS_DIR: base, MOCK_STATE_DIR: tmp() });
  assert.equal(r3.status, 1);
  assert.match(r3.stdout + r3.stderr, /overlay folder may only contain \.md files: nested/);

  scenarioTree(scen, 'esc', `name: esc\ndescription: t\nclock: "2026-03-16T08:00:00Z"\nbackend: { modes: [], bugs: [] }\ndesigns: ../plain/overlays/designs\n`);
  const r4 = cli(['scenario', 'apply', 'esc'], { SCENARIOS_DIR: scen, MOCK_TOOLS_DIR: base, MOCK_STATE_DIR: tmp() });
  assert.equal(r4.status, 1);
  assert.match(r4.stdout + r4.stderr, /overlay path leaves the scenario folder: \.\.\/plain\/overlays\/designs/);

  // the good one applies
  const good = cli(['scenario', 'apply', 'plain'], { SCENARIOS_DIR: scen, MOCK_TOOLS_DIR: base, MOCK_STATE_DIR: tmp() });
  assert.equal(good.status, 0, good.stderr);
});

test('sourcesEffective: duplicate ids and unknown testids in overlays are refused and named', () => {
  const base = tmp();
  const scen = tmp();
  baseTree(base);
  scenarioTree(scen, 'dup', SCENARIO('dup'), {
    'overlays/docs/prd.md': '# Dup\n\nOwner: a fake role.\n\n### §1 Basics\n\n§1.1 One.\n§1.1 Two.\n',
  });
  const out = path.join(tmp(), 'dup');
  const r = sourcesEffective('dup', out, scen, base);
  assert.ok(r.problems.some((p) => /docs\/prd\.md: duplicate section id §1\.1/.test(p)), r.problems.join('\n'));

  scenarioTree(scen, 'unplanted', SCENARIO('unplanted'), {
    'overlays/designs/gift.md': DESIGN('gift').replace('- `search-input`', '- `gift-wrap-toggle`'),
  });
  const out2 = path.join(tmp(), 'un');
  const r2 = sourcesEffective('unplanted', out2, scen, base);
  assert.ok(r2.problems.some((p) => /testid "gift-wrap-toggle" is not in the app/.test(p)), r2.problems.join('\n'));

  // the same overlay with the Planted marker is accepted
  scenarioTree(scen, 'planted', SCENARIO('planted'), {
    'overlays/designs/gift.md': DESIGN('gift').replace('# Design: gift\n', '# Design: gift\nPlanted: missing-testids\n').replace('- `search-input`', '- `gift-wrap-toggle`'),
  });
  const out3 = path.join(tmp(), 'pl');
  assert.deepEqual(sourcesEffective('planted', out3, scen, base).problems, []);
  const m = JSON.parse(fs.readFileSync(path.join(out3, 'sources.json'), 'utf8'));
  assert.deepEqual(m.files.find((f: any) => f.path === 'designs/gift.md')?.planted, ['missing-testids']);
});

test('sources effective refuses an unknown scenario with a clean message', () => {
  const r = cli(['sources', 'effective', 'no-such-scenario', '--out', path.join(tmp(), 'x')]);
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /unknown scenario: no-such-scenario/);
  assert.doesNotMatch(r.stdout + r.stderr, /at Object\.|TypeError/);
});
