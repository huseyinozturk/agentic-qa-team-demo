// Which ready cases did the Automation engineer leave out? That is not its
// choice: every ready case needs a spec that holds a test, or a row in the
// report that names what makes the spec impossible. The budget, the time or the
// number of cases is never such a reason. team-round.sh asks after the web step.
// It does not check that a spec tests every step, or that a named need is real.
//   node scripts/unwritten-cases.ts <workspace>
// Prints one case id per line. Exit code: 0 none left out, 1 some, 2 error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCases } from './source-coverage.ts';

const bare = (s: string) => s.replace(/[`*]/g, '').trim();
const NO_REASON = /budget|too many|unfinished|not (?:yet|reached|started|done)|no time|ran out|out of (?:time|turns)|(?:further|later|next|another) run|\bturns\b/i;

export function unwrittenCases(dir: string): string[] {
  const files = (d: string, end: string) => (fs.existsSync(path.join(dir, d)) ? fs.readdirSync(path.join(dir, d)).filter((f) => f.endsWith(end)).map((f) => fs.readFileSync(path.join(dir, d, f), 'utf8')) : []);
  const done = new Set<string>();
  for (const text of files('e2e/web', '.spec.ts')) {
    const id = text.match(/^\/\/ case:\s*(\S+)/m)?.[1];
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (id && /^\s*test(?:\.only)?\s*\(/m.test(code)) done.add(id);
  }
  for (const text of files('docs/qa-team/automation', '-web.md'))
    for (const line of text.split('\n').filter((l) => l.trim().startsWith('|'))) {
      const [id, , state, ...need] = line.trim().replace(/^\||\|$/g, '').split('|').map(bare);
      const why = need.join(' ').trim();
      if (/^not (automated|in app)$/i.test(state ?? '') && /[a-z]/i.test(why) && !NO_REASON.test(why)) done.add(id);
    }
  const ready = loadCases(dir).filter((c) => /status:\s*ready\b/.test(c.head)).map((c) => c.id);
  if (!ready.length) throw new Error(`no ready case in ${path.join(dir, 'docs/cases')}`);
  return ready.filter((id) => !done.has(id));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('usage: node scripts/unwritten-cases.ts <workspace>');
    const left = unwrittenCases(path.resolve(process.argv[2]));
    for (const id of left) console.log(id);
    process.exitCode = left.length ? 1 : 0;
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exitCode = 2;
  }
}
