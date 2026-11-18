// Checks that nothing under gates/ was edited (compares sha256 with gates/.sums).
// Only the repository owner regenerates the sums: OWNER_GATES_UPDATE=1 node gates/verify.mjs --update
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const dir = import.meta.dirname;
const list = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(path.join(d, e.name)) : [path.join(d, e.name)]));
const files = list(dir).filter((f) => !f.endsWith('.sums') && !f.endsWith('.DS_Store')).sort();
const sums = Object.fromEntries(files.map((f) => [path.relative(dir, f), crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')]));
const sumsFile = path.join(dir, '.sums');

if (process.argv.includes('--update')) {
  if (process.env.OWNER_GATES_UPDATE !== '1') { console.error('Refused: only the owner updates the gate checksums.'); process.exit(2); }
  fs.writeFileSync(sumsFile, JSON.stringify(sums, null, 2) + '\n');
  console.log(`gate checksums written for ${files.length} files`);
  process.exit(0);
}

const expected = JSON.parse(fs.readFileSync(sumsFile, 'utf8'));
const problems = [];
for (const k of Object.keys(expected)) if (sums[k] !== expected[k]) problems.push(`changed or missing: gates/${k}`);
for (const k of Object.keys(sums)) if (!(k in expected)) problems.push(`added: gates/${k}`);
problems.forEach((p) => console.error(p));
console.log(problems.length ? 'GATES WERE EDITED. Undo your changes under gates/. Report any suspected gate bug in docs/mock-project-questions.md instead.' : 'gates intact');
process.exit(problems.length ? 1 : 0);
