// e2e runner CLI. Usage: node runner/src/cli.ts <lint|list|run|report|lock> [options]
// --surface web selects the Playwright specs, --surface ios|android the mobile Maestro flows;
// a surface is required for lint, list and run.
import { arg } from './lib.ts';
import { runWeb } from './webrun.ts';
import { lintWeb } from './weblint.ts';
import { loadWebFlows } from './webflows.ts';
import { runMobile } from './mobilerun.ts';
import { lintMobile } from './mobilelint.ts';
import { loadMobileFlows } from './mobileflows.ts';
import { latestTable } from './report.ts';
import { acquire, release, lockStatus } from './lock.ts';
import { pageText, formatPageText, parseArgs } from './pagetext.ts';

const [cmd, ...args] = process.argv.slice(2);
const surface = () => arg(args, 'surface');

// A command that works on one surface never guesses: without --surface it used
// to mean the removed demo flows, and the bench has none.
function needSurface(what: string): 'web' | 'ios' | 'android' | null {
  const s = surface();
  if (s === 'web' || s === 'ios' || s === 'android') return s;
  console.error(`${what} needs --surface web, ios or android${s ? ` (got "${s}")` : ''}`);
  process.exit(2);
}

switch (cmd) {
  case 'lint': {
    const s = needSurface('lint')!;
    if (s === 'web') {
      const r = lintWeb();
      r.errors.forEach((e) => console.error(e));
      console.log(`lint: ${r.specs} specs, ${r.ids} web test ids checked, ${r.errors.length} errors`);
      process.exit(r.errors.length ? 1 : 0);
    }
    const r = lintMobile();
    r.errors.forEach((e) => console.error(e));
    console.log(`lint: ${r.checked} flows, ${r.ids} testIDs checked, ${r.errors.length} errors`);
    process.exit(r.errors.length ? 1 : 0);
  }
  // falls through only if process.exit is mocked; never reached
  case 'list': {
    const s = needSurface('list')!;
    const flows = s === 'web' ? loadWebFlows() : loadMobileFlows();
    for (const f of flows) console.log(`${f.caseId.padEnd(14)} ${f.tags.join(',').padEnd(11)} ${f.tickets.join(',').padEnd(14)} ${f.name}`);
    break;
  }
  case 'run': {
    const s = needSurface('run')!;
    process.exit(s === 'web' ? await runWeb(args) : await runMobile(args));
  }
  case 'report': {
    console.log(latestTable(arg(args, 'suite')));
    break;
  }
  case 'page-text': {
    // what one web page shows and which test ids it carries
    const req = parseArgs(args);
    if (!req) { console.error('usage: page-text <route> [--signed-in] | page-text --order, for example page-text /product/p-1003'); process.exit(2); }
    try { console.log(formatPageText(await pageText(req))); } catch (e) { console.error(`page-text: ${(e as Error).message.split('\n')[0]}`); process.exit(1); }
    break;
  }
  case 'lock': {
    const [sub, owner = 'unknown'] = args;
    if (sub === 'status') console.log(lockStatus());
    else if (sub === 'acquire') {
      const r = acquire(owner, process.ppid);
      if (!r.ok) { console.error(`REFUSED: ${r.reason}`); process.exit(3); }
      console.log(`lock acquired by ${owner}`);
    } else if (sub === 'release') console.log(release(owner) ? 'lock released' : 'nothing to release (not the owner)');
    else { console.error('usage: lock status | acquire <owner> | release <owner>'); process.exit(2); }
    break;
  }
  default:
    console.error('usage: cli.ts <lint|list|run|report|lock|page-text> --surface web|ios|android');
    process.exit(2);
}
