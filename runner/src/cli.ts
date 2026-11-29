// e2e runner CLI. Usage: node runner/src/cli.ts <lint|list|run|report|lock> [options]
// --surface web selects the Playwright specs, --surface ios|android the mobile Maestro flows;
// without it everything is Maestro (the old demo), as before.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadFlows, arg } from './lib.ts';
import { lint } from './lint.ts';
import { run } from './run.ts';
import { runWeb } from './webrun.ts';
import { lintWeb } from './weblint.ts';
import { loadWebFlows } from './webflows.ts';
import { runMobile } from './mobilerun.ts';
import { lintMobile } from './mobilelint.ts';
import { loadMobileFlows } from './mobileflows.ts';
import { nightlyReport, latestTable } from './report.ts';
import { acquire, release, lockStatus } from './lock.ts';
import { testIdReport } from './testids.ts';
import { pageText, formatPageText, parseArgs } from './pagetext.ts';
import { readJson } from './lib.ts';

const [cmd, ...args] = process.argv.slice(2);
const surface = () => arg(args, 'surface');
const isMobile = () => surface() === 'ios' || surface() === 'android';

switch (cmd) {
  case 'lint': {
    if (surface() === 'web') {
      const r = lintWeb();
      r.errors.forEach((e) => console.error(e));
      console.log(`lint: ${r.specs} specs, ${r.ids} web test ids checked, ${r.errors.length} errors`);
      process.exit(r.errors.length ? 1 : 0);
    }
    if (isMobile()) {
      const r = lintMobile();
      r.errors.forEach((e) => console.error(e));
      console.log(`lint: ${r.checked} flows, ${r.ids} testIDs checked, ${r.errors.length} errors`);
      process.exit(r.errors.length ? 1 : 0);
    }
    const r = lint();
    r.errors.forEach((e) => console.error(`error: ${e}`));
    console.log(`lint: ${r.checked} flows, ${r.ids} app testIDs checked, ${r.errors.length} errors`);
    process.exit(r.errors.length ? 1 : 0);
  }
  // falls through only if process.exit is mocked; never reached
  case 'list': {
    if (surface() === 'web') {
      for (const f of loadWebFlows()) console.log(`${f.caseId.padEnd(14)} ${f.tags.join(',').padEnd(11)} ${f.tickets.join(',').padEnd(14)} ${f.name}`);
      break;
    }
    if (isMobile()) {
      for (const f of loadMobileFlows()) console.log(`${f.caseId.padEnd(14)} ${f.tags.join(',').padEnd(11)} ${f.tickets.join(',').padEnd(14)} ${f.name}`);
      break;
    }
    for (const f of loadFlows()) console.log(`${f.caseId.padEnd(14)} ${f.tags.join(',').padEnd(11)} ${f.tickets.join(',').padEnd(8)} ${f.name}`);
    break;
  }
  case 'run':
    if (surface() === 'web') process.exit(await runWeb(args));
    if (isMobile()) process.exit(await runMobile(args));
    process.exit(await run(args));
  case 'report': {
    if (args.includes('--nightly')) {
      const { text, date } = nightlyReport();
      // a workspace report is named by the task's date, not the run's clock:
      // without --out only print it, so no second report is left behind
      if (!arg(args, 'out') && fs.existsSync(path.join(ROOT, '.workspace.json'))) {
        console.log(text);
        console.log('not written (a workspace needs --out <file>)');
        break;
      }
      const out = arg(args, 'out') ?? path.join(ROOT, `docs/qa-team/runs/${date}-nightly.md`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, text);
      console.log(text);
      console.log(`written: ${path.relative(ROOT, out)}`);
    } else console.log(latestTable(arg(args, 'suite')));
    break;
  }
  case 'testids': {
    const r = testIdReport();
    fs.writeFileSync(path.join(ROOT, 'docs/qa-team/testid-requests.md'), r.text);
    console.log(r.text);
    break;
  }
  case 'page-text': {
    // what one web page shows and which test ids it carries
    const req = parseArgs(args);
    if (!req) { console.error('usage: page-text <route> [--signed-in] | page-text --order, for example page-text /product/p-1003'); process.exit(2); }
    try { console.log(formatPageText(await pageText(req))); } catch (e) { console.error(`page-text: ${(e as Error).message.split('\n')[0]}`); process.exit(1); }
    break;
  }
  case 'plan': {
    type Plan = { name: string; suite: string; env: string; trigger: string };
    const plans = readJson<{ plans: Plan[] }>(path.join(ROOT, 'e2e/test-plan.json')).plans;
    const [sub, name] = args;
    if (sub === 'run') {
      const p = plans.find((x) => x.name === name);
      if (!p) { console.error('unknown plan ' + name); process.exit(2); }
      console.log('plan ' + p.name + ': suite ' + p.suite + ' on ' + p.env + ' (trigger: ' + p.trigger + ')');
      process.exit(await run(['--suite', p.suite, '--env', p.env, ...args.slice(2)]));
    }
    console.log('plan                  suite       env       trigger');
    for (const p of plans) console.log(p.name.padEnd(21) + ' ' + p.suite.padEnd(11) + ' ' + p.env.padEnd(9) + ' ' + p.trigger);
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
    console.error('usage: cli.ts <lint|list|run|report|lock|testids|plan|page-text>');
    process.exit(2);
}
