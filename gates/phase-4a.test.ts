// Gate for phase 4A: design documents, document overlays, `control sources`. OWNER-ONLY: do not edit.
// No simulator or browser is used here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, FIX, tmpdir, control } from './lib.ts';

const SCEN = path.join(FIX, 'scenarios-sources');
const TOOLS = path.join(FIX, 'tools-sources');
const env = { SCENARIOS_DIR: SCEN, MOCK_TOOLS_DIR: TOOLS };
const effective = (name: string, out: string) => control(['sources', 'effective', name, '--out', out], env);
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);

// the rule from the phase file: literal ids in the app source, template ids as patterns
function knownIds(): { exact: Set<string>; patterns: RegExp[] } {
  const files = [...walk(path.join(ROOT, 'web/src')), ...walk(path.join(ROOT, 'mobile/src')), path.join(ROOT, 'mobile/App.tsx')].filter((f) => /\.tsx?$/.test(f));
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:data-testid|testID)=(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
      const lit = m[1] ?? m[2];
      if (lit.includes('${')) patterns.push(new RegExp('^' + lit.replace(/[.*+?^()|[\]\\]/g, '\\$&').replace(/\$\{[^}]*\}/g, '.+') + '$'));
      else exact.add(lit);
    }
  }
  return { exact, patterns };
}

const SCREENS = ['sign-in', 'catalog', 'product', 'cart', 'checkout', 'order', 'order-tracking'];

test('the base design documents have the required shape and only real testids', () => {
  const known = knownIds();
  for (const s of SCREENS) {
    const f = path.join(ROOT, 'mock-tools/designs', `${s}.md`);
    assert.ok(fs.existsSync(f), `mock-tools/designs/${s}.md is missing`);
    const t = fs.readFileSync(f, 'utf8');
    assert.match(t, /^# Design: .+/m, `${s}: title line`);
    assert.match(t, new RegExp(`^Screen id: ${s}$`, 'm'), `${s}: "Screen id: ${s}"`);
    assert.match(t, /^Owner: Design \(a fake role\)\./m, `${s}: owner line`);
    const els = [...t.matchAll(/^- `([^`]+)`: .+$/gm)].map((m) => m[1]);
    assert.ok(els.length >= 4, `${s}: at least 4 elements, found ${els.length}`);
    const d = [...t.matchAll(/^D(\d+) .+$/gm)].map((m) => m[1]);
    assert.ok(d.length >= 3, `${s}: at least 3 behaviour lines, found ${d.length}`);
    assert.equal(new Set(d).size, d.length, `${s}: duplicate D ids`);
    for (const id of els) assert.ok(known.exact.has(id) || known.patterns.some((p) => p.test(id)), `${s}: testid "${id}" is not in the app`);
    assert.doesNotMatch(t, /Planted:/, `${s}: the base must not carry a Planted marker`);
  }
});

test('`control sources check` passes on the base and names the problem on a broken one', () => {
  const ok = control(['sources', 'check']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /sources ok/);
  // a broken base: a design with a made-up testid and a duplicate behaviour id
  const dir = tmpdir('src-bad-');
  fs.cpSync(path.join(ROOT, 'mock-tools'), dir, { recursive: true });
  const f = path.join(dir, 'designs/cart.md');
  fs.writeFileSync(f, read(f).replace(/^- `[^`]+`: .+$/m, '- `totally-made-up-id`: nothing').replace(/^D2 /m, 'D1 '));
  const bad = control(['sources', 'check'], { MOCK_TOOLS_DIR: dir });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout + bad.stderr, /cart\.md/);
  assert.match(bad.stdout + bad.stderr, /totally-made-up-id/);
  assert.match(bad.stdout + bad.stderr, /D1/);
});

test('every existing section id of the three base documents is still there, and is unique', () => {
  const ids = JSON.parse(read(FIX, 'sources/section-ids.json')) as Record<string, string[]>;
  for (const [doc, list] of Object.entries(ids)) {
    const t = read(ROOT, 'mock-tools/docs', `${doc}.md`);
    const now = [...t.matchAll(/^§(\d+\.\d+)/gm)].map((m) => m[1]);
    for (const id of list) assert.ok(now.includes(id), `${doc}: §${id} disappeared`);
    assert.equal(new Set(now).size, now.length, `${doc}: duplicate § ids`);
  }
});

test('sources effective: base files stay, overlay files replace or add, origins are recorded', () => {
  const out = path.join(tmpdir(), 'eff');
  const r = effective('ov-ok', out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(read(out, 'docs/prd.md'), /threshold is 75/, 'the overlay replaces prd.md');
  assert.match(read(out, 'docs/api-spec.md'), /GET \/cart returns the cart/, 'a document without an overlay stays as in the base');
  assert.ok(fs.existsSync(path.join(out, 'docs/release-notes.md')), 'a new document is added');
  assert.match(read(out, 'designs/cart.md'), /line count/, 'the overlay replaces the cart design');
  assert.ok(fs.existsSync(path.join(out, 'designs/wishlist.md')), 'a new design is added');
  assert.match(read(out, 'designs/sign-in.md'), /A wrong code shows an error/, 'a design without an overlay stays');
  const m = JSON.parse(read(out, 'sources.json')) as { scenario: string; files: { path: string; origin: string; sha256: string; planted?: string[] }[] };
  assert.equal(m.scenario, 'ov-ok');
  const origin = (p: string) => m.files.find((x) => x.path === p)?.origin;
  assert.equal(origin('docs/prd.md'), 'overlay-replaced');
  assert.equal(origin('docs/api-spec.md'), 'base');
  assert.equal(origin('docs/release-notes.md'), 'overlay-added');
  assert.equal(origin('designs/cart.md'), 'overlay-replaced');
  assert.equal(origin('designs/wishlist.md'), 'overlay-added');
  assert.equal(origin('designs/sign-in.md'), 'base');
  const paths = m.files.map((x) => x.path);
  assert.deepEqual(paths, [...paths].sort(), 'files are sorted by path');
  const prd = m.files.find((x) => x.path === 'docs/prd.md')!;
  assert.equal(prd.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(out, 'docs/prd.md'))).digest('hex'));
});

test('sources effective is deterministic and leaves foreign files alone', () => {
  const a = path.join(tmpdir(), 'a');
  const b = path.join(tmpdir(), 'b');
  fs.mkdirSync(a, { recursive: true });
  fs.writeFileSync(path.join(a, 'keep-me.txt'), 'mine');
  assert.equal(effective('ov-ok', a).status, 0);
  assert.equal(effective('ov-ok', b).status, 0);
  assert.equal(read(a, 'sources.json'), read(b, 'sources.json'), 'same input, same sources.json');
  for (const f of walk(b).filter((x) => x.endsWith('.md'))) assert.equal(read(f), read(a, path.relative(b, f)), `${path.relative(b, f)} differs`);
  assert.equal(read(a, 'keep-me.txt'), 'mine', 'a file the command did not write must survive');
  // a second run over the same folder works and still keeps it
  assert.equal(effective('ov-ok', a).status, 0);
  assert.equal(read(a, 'keep-me.txt'), 'mine');
});

test('a scenario without overlays gives exactly the base sources', () => {
  const out = path.join(tmpdir(), 'plain');
  const r = control(['sources', 'effective', 'mobile-clean', '--out', out]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const m = JSON.parse(read(out, 'sources.json')) as { files: { path: string; origin: string }[] };
  assert.ok(m.files.length >= 10, `three docs and seven designs, found ${m.files.length}`);
  assert.ok(m.files.every((f) => f.origin === 'base'));
  assert.equal(read(out, 'docs/prd.md'), read(ROOT, 'mock-tools/docs/prd.md'));
});

test('the Planted marker lets a design list testids the app does not have; without it that is refused', () => {
  const out = path.join(tmpdir(), 'pl');
  const ok = effective('ov-planted', out);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const m = JSON.parse(read(out, 'sources.json')) as { files: { path: string; planted?: string[] }[] };
  assert.deepEqual(m.files.find((f) => f.path === 'designs/gift-wrap.md')?.planted, ['missing-testids']);
  const bad = effective('ov-unplanted', path.join(tmpdir(), 'un'));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout + bad.stderr, /gift-wrap-toggle/);
});

test('a duplicate section id inside an overlay document is refused and named', () => {
  const r = effective('ov-dupid', path.join(tmpdir(), 'dup'));
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /prd\.md/);
  assert.match(r.stdout + r.stderr, /1\.1/);
});

test('scenario validation: bad overlay folders are named, and apply refuses them', () => {
  const run = (name: string) => control(['scenario', 'apply', name], { ...env, MOCK_STATE_DIR: tmpdir() });
  const missing = run('ov-missing');
  assert.equal(missing.status, 1);
  assert.match(missing.stdout + missing.stderr, /missing designs overlay: overlays\/nope/);
  assert.match(missing.stdout + missing.stderr, /missing docs overlay: overlays\/nada/);
  const type = run('ov-bad-type');
  assert.equal(type.status, 1);
  assert.match(type.stdout + type.stderr, /overlay folder may only contain \.md files: notes\.txt/);
  const sub = run('ov-subfolder');
  assert.equal(sub.status, 1);
  assert.match(sub.stdout + sub.stderr, /overlay folder may only contain \.md files: nested/);
  const esc = run('ov-escape');
  assert.equal(esc.status, 1);
  assert.match(esc.stdout + esc.stderr, /overlay path leaves the scenario folder: \.\.\/ov-ok\/overlays\/designs/);
  // and a good one applies
  const good = run('ov-ok');
  assert.equal(good.status, 0, good.stdout + good.stderr);
});

test('sources effective refuses a scenario that fails validation', () => {
  const r = effective('ov-escape', path.join(tmpdir(), 'esc'));
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /leaves the scenario folder/);
  const none = effective('no-such-scenario', path.join(tmpdir(), 'nx'));
  assert.equal(none.status, 1);
  assert.match(none.stdout + none.stderr, /unknown scenario/);
});

test('docs: the guides and the decisions file mention the new parts', () => {
  const mt = read(ROOT, 'mock-tools/README.md');
  for (const w of ['sources effective', 'sources check', 'DESIGN cart D2', 'overlay']) assert.ok(mt.includes(w), `mock-tools/README.md must mention "${w}"`);
  const sr = read(ROOT, 'scenarios/README.md');
  assert.ok(sr.includes('designs:') && sr.includes('docs:'), 'scenarios/README.md must describe designs: and docs:');
  assert.match(read(ROOT, 'docs/mock-project-decisions.md'), /^#+\s*Phase 4A/m);
});
