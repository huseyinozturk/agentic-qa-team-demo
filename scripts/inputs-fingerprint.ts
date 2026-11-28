// One sha256 over everything the team reads for a scenario: every file of the
// arena's inputs/ folder (path and content). The build is deterministic, so two
// fingerprints differ only when the sources differ. team-round.sh saves it with
// a round and refuses to continue from a round whose inputs have changed.
//   node scripts/inputs-fingerprint.ts <inputs folder>
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function inputsFingerprint(dir: string): string {
  const files: string[] = [];
  const visit = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) visit(p);
      else files.push(p);
    }
  };
  visit(dir);
  if (!files.length) throw new Error(`no files in ${dir}`);
  const h = crypto.createHash('sha256');
  for (const rel of files.map((f) => path.relative(dir, f)).sort()) {
    const body = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
    h.update(`${rel}\0${body}\n`);
  }
  return h.digest('hex');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir)) {
    console.error('usage: node scripts/inputs-fingerprint.ts <inputs folder>');
    process.exit(2);
  }
  console.log(inputsFingerprint(dir));
}
