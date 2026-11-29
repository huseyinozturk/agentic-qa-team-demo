// The Lead's evidence checks, as code. A handoff is accepted only if what it claims can be re-derived.
// In a workspace the bench steps are checked on the files they wrote, whatever
// status their task has: no bench role marks its task done. A missing output is
// OPEN. The check proves that a cited source exists, not that it supports the step.
//   node scripts/lead-check.ts [--review file] [--apply]
//   --review  compare the Lead's review note (accepted/rejected lists) with the mechanical result
//   --apply   write status: rejected (and the reason) into rejected task files
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadRuns, arg, walk } from '../runner/src/lib.ts';
import { lint } from '../runner/src/lint.ts';
import { redact } from './redact.ts';
import { batches } from '../runner/src/report.ts';
import { caseCoverage, coverageLine } from '../runner/src/coverage.ts';

const TASK_DIR = path.join(ROOT, 'docs/qa-team/lead/tasks');
const args = process.argv.slice(2);
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p: string) => fs.existsSync(path.join(ROOT, p));
// The workspace's effective sources and tracker (inputs/) when this is a
// workspace; the classic demo's fixtures when it is the repository itself.
const BENCH = exists('inputs/docs/prd.md');
const tickets = (file: string) => {
  const doc = JSON.parse(read(file)) as { tickets: { key: string; acceptance_criteria?: string[]; acceptanceCriteria?: string[] }[] };
  return doc.tickets.map((t) => ({ key: t.key, acceptanceCriteria: t.acceptance_criteria ?? t.acceptanceCriteria ?? [] }));
};
const tracker = tickets(BENCH ? 'inputs/tracker/all-tickets.json' : 'fixtures/tracker.json');
const DOCS: Record<string, string> = BENCH
  ? { PRD: 'inputs/docs/prd.md', API: 'inputs/docs/api-spec.md', 'DESIGN-NOTES': 'inputs/docs/design-notes.md', Design: 'inputs/docs/design-notes.md' }
  : { PRD: 'fixtures/docs/prd.md', API: 'fixtures/docs/api-spec.md', Design: 'fixtures/docs/design-notes.md' };

function frontmatter(text: string): Record<string, string> {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  return Object.fromEntries((m?.[1] ?? '').split('\n').map((l) => [l.split(':')[0].trim(), l.slice(l.indexOf(':') + 1).trim()]));
}
const section = (text: string, name: string) => text.match(new RegExp(`^## ${name}[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm'))?.[1].trim() ?? '';
const paths = (s: string) => [...s.matchAll(/`((?:docs|e2e|results)\/[^`\s]+)`/g)].map((m) => m[1]);

// open: the task was never handed off (status is not done), so there is nothing
// to re-derive; it is neither accepted nor rejected
type Verdict = { id: string; to: string; ok: boolean; open: boolean; reasons: string[]; file: string };

function clarificationStatus(id: string): string | null {
  const f = 'docs/cases/clarifications.md';
  if (!exists(f)) return null;
  const m = read(f).match(new RegExp(`^## ${id}:[^\\n]*\\nstatus: (\\w+)`, 'm'));
  return m ? m[1] : null;
}

// Every case, step and expectation must name a source that really exists.
function checkCaseFile(file: string, reasons: string[], seen: Map<string, string>) {
  const blocks = read(file).split(/^## /m).slice(1);
  for (const b of blocks) {
    const id = b.match(/^([a-z]+-\d{3}):/)?.[1];
    if (!id) continue; // not a case (for example the clarifications file)
    if (seen.has(id) && seen.get(id) !== file) reasons.push(`case id ${id} is defined twice (${seen.get(id)} and ${file})`);
    seen.set(id, file);
    const blocked = /status: blocked/.test(b);
    for (const line of b.split('\n').filter((l) => /^\d+\.\s/.test(l))) {
      const src = line.match(/Source:\s*(.*)$/)?.[1];
      if (!src) { reasons.push(`${id}: step without a Source: "${line.slice(0, 60)}"`); continue; }
      for (const tok of src.split(',').map((s) => s.trim())) {
        let m: RegExpMatchArray | null;
        if ((m = tok.match(/^(PRD|API|DESIGN-NOTES|Design) §(\d+\.\d+)$/))) {
          if (!read(DOCS[m[1]]).includes(`§${m[2]} `)) reasons.push(`${id}: source "${tok}" does not exist`);
        } else if ((m = tok.match(/^DESIGN ([A-Za-z0-9_-]+) D(\d+)$/))) {
          const f = `inputs/designs/${m[1]}.md`;
          if (!exists(f) || !new RegExp(`^D${m[2]}\\b`, 'm').test(read(f))) reasons.push(`${id}: source "${tok}" does not exist`);
        } else if ((m = tok.match(/^([A-Z]+-\d+) AC(\d+)$/))) {
          const t = tracker.find((x) => x.key === m![1]);
          if (!t) reasons.push(`${id}: source ticket ${m[1]} does not exist`);
          else if (!t.acceptanceCriteria.some((a) => a.startsWith(`AC${m![2]}:`))) reasons.push(`${id}: source "${tok}" does not exist (${m[1]} has ${t.acceptanceCriteria.length} acceptance criteri${t.acceptanceCriteria.length === 1 ? 'on' : 'a'})`);
        } else if ((m = tok.match(/^Clarification (C\d+)$/))) {
          const st = clarificationStatus(m[1]);
          if (!st) reasons.push(`${id}: source "${tok}" does not exist`);
          else if (st !== 'answered' && !blocked) reasons.push(`${id}: is marked ready but "${tok}" is still ${st}`);
        } else reasons.push(`${id}: unknown source format "${tok}"`);
      }
    }
  }
}

// ---- the bench steps of a workspace: what each one wrote, re-derived ----

const casesFiles = () =>
  exists('docs/cases')
    ? walk(path.join(ROOT, 'docs/cases')).filter((x) => x.endsWith('.md') && !/clarifications|README/.test(x)).map((x) => path.relative(ROOT, x))
    : [];
const rows = (text: string) =>
  text.split('\n').filter((l) => /^\s*\|/.test(l)).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
const bare = (s: string) => s.replace(/[`*]/g, '').trim();
// `product-card-${id}` and `product-card-${productId}` are the same dynamic id
const template = (id: string) => id.replace(/\$\{[^}]*\}/g, '${}');

// the header fields of every case in docs/cases/, with the sources its steps cite
function caseHeads() {
  return casesFiles().flatMap((f) => read(f).split(/^## /m).slice(1)).flatMap((b) => {
    const id = b.match(/^([a-z]+-\d{3}):/)?.[1];
    if (!id) return [];
    const cites = b.split('\n').filter((l) => /^\d+\.\s/.test(l)).flatMap((l) => (l.match(/Source:\s*(.*)$/)?.[1] ?? '').split(',').map((s) => s.trim()));
    return [{ id, type: b.match(/^type:\s*([a-z0-9-]+)/m)?.[1] ?? '', group: b.match(/^group:\s*(\S+)/m)?.[1] ?? '', ready: /^type:.*\bstatus: ready\b/m.test(b), cites }];
  });
}

// Every group the owner decided to test with `api` has an API case, and its API
// cases cite every API statement among the group's inputs. It cannot tell
// whether a step checks every outcome of the statement it cites.
function checkApiCases(reasons: string[]) {
  const file = 'docs/qa-team/lead/strategy-decision.json';
  if (!exists(file)) return; // no strategy: the flow cases are the whole task
  const groups = (JSON.parse(read(file)) as { groups: { id: string; inputs: string[]; test_types: string[] }[] }).groups.filter((g) => g.test_types.includes('api'));
  const cases = caseHeads().filter((c) => c.type === 'api');
  for (const c of cases) if (!groups.some((g) => g.id === c.group)) reasons.push(`${c.id}: an api case needs "group: <id>" of a group the strategy tests with api (${c.group || 'no group line'})`);
  for (const g of groups) {
    const own = cases.filter((c) => c.group === g.id);
    if (!own.length) { reasons.push(`group ${g.id}: the strategy asks for api, but no api case names this group`); continue; }
    const missing = g.inputs.filter((i) => /^API §/.test(i) && !own.some((c) => c.cites.includes(i)));
    if (missing.length) reasons.push(`group ${g.id}: no step of its api cases cites ${missing.join(', ')}`);
  }
}

type Step = { output: (date: string) => string[]; check: (date: string, reasons: string[]) => void };

const STEPS: Record<string, Step> = {
  watcher: {
    output: (d) => [`docs/qa-team/watch/${d}.md`],
    check(d, reasons) {
      const body = read(`docs/qa-team/watch/${d}.md`);
      if (Object.keys(redact(body).hits).length) reasons.push('report contains a secret-like value');
      const dataFile = `inputs/watch/${d}-data.json`;
      if (!exists(dataFile)) { reasons.push(`cannot check the changed tickets: ${dataFile} is missing`); return; }
      const data = JSON.parse(read(dataFile)) as { tickets?: { key: string }[] };
      for (const t of data.tickets ?? [])
        if (!new RegExp(`\\b${t.key}\\b`).test(body)) reasons.push(`changed ticket ${t.key} is missing from the report`);
    },
  },
  analyst: {
    output: () => (casesFiles().length ? casesFiles() : ['docs/cases/<area>.md']),
    check(_d, reasons) {
      const seen = new Map<string, string>();
      for (const p of casesFiles()) checkCaseFile(p, reasons, seen);
      if (!seen.size) { reasons.push('no case found in docs/cases/'); return; }
      checkApiCases(reasons);
    },
  },
  'automation-engineer': {
    output: () => ['docs/qa-team/testid-requests.md'],
    check(_d, reasons) {
      const text = read('docs/qa-team/testid-requests.md');
      const table = rows(text);
      if (!table.some((r) => /^missing test ?id$/i.test(bare(r[0] ?? '')))) { reasons.push('docs/qa-team/testid-requests.md has no "Missing testID" table'); return; }
      const app = new Set(read('inputs/app-testids.txt').split('\n').map((l) => template(l.trim())).filter(Boolean));
      const ids = new Set(table.map((r) => bare(r[0] ?? '')).filter((id) => id && !/^missing test ?id$/i.test(id) && !/^[-: ]+$/.test(id)));
      const lines = text.split('\n').map((l) => bare(l.replace(/^\s*[-*]\s+/, '')));
      for (const id of ids) {
        if (app.has(template(id))) reasons.push(`${id}: listed as missing, but inputs/app-testids.txt has it`);
        if (!lines.some((l) => l.startsWith(`${id}: on the page`) || l.startsWith(`${id}: not on the page`))) reasons.push(`${id}: no page-text line ("on the page" or "not on the page")`);
      }
    },
  },
  'automation-engineer-web': {
    output: (d) => [`docs/qa-team/automation/${d}-web.md`],
    check(d, reasons) {
      const cases = rows(read(`docs/qa-team/automation/${d}-web.md`)).filter((r) => /^[a-z]+-\d{3}$/.test(bare(r[0] ?? '')) && r.length >= 4);
      if (!cases.length) { reasons.push('the automation report has no case rows'); return; }
      const listed = new Set(cases.map((r) => bare(r[0])));
      for (const c of caseHeads()) if (c.ready && !listed.has(c.id)) reasons.push(`${c.id}: a ready case without a row in the report`);
      const runs = loadRuns();
      for (const r of cases) {
        const id = bare(r[0]);
        if (bare(r[2]).toLowerCase() === 'not automated' && !bare(r[3])) reasons.push(`${id}: not automated, but the row does not say what it needs`);
        if (bare(r[2]).toLowerCase() !== 'verified') continue;
        const spec = bare(r[1]);
        // a bare file name means the spec folder
        const found = spec && (exists(spec) || (!spec.includes('/') && exists(`e2e/web/${spec}`)));
        if (!found) reasons.push(`${id}: verified, but its spec does not exist: ${spec || '(none)'}`);
        const passed = runs.filter((x) => x.caseId === id && x.ok && x.mode === 'live');
        // a row may also name earlier failed tries: one cited run or batch must be a live pass
        const cited = [...r.slice(3).join('|').matchAll(/\d{8}T\d{6}Z_[A-Za-z0-9_-]+/g)].map((m) => m[0]);
        if (!passed.length) reasons.push(`${id}: verified, but results/runs.jsonl has no passing live run`);
        else if (cited.length && !cited.some((c) => passed.some((x) => x.runId === c || x.batchId === c))) reasons.push(`${id}: verified, but no run it cites is a passing live run of this case`);
      }
    },
  },
  'runner-live': {
    output: (d) => [`docs/qa-team/runs/${d}-nightly.md`, 'docs/qa-team/runs/classes.json'],
    check(d, reasons) {
      const all = batches();
      const cur = all[all.length - 1];
      if (!cur) { reasons.push('no regression batch in results/runs.jsonl to recount'); return; }
      const pass = cur.runs.filter((r) => r.ok).length;
      const fail = cur.runs.length - pass;
      const body = bare(read(`docs/qa-team/runs/${d}-nightly.md`));
      // the CLI writes "Pass: 12 / Fail: 1"; the Runner also writes "12 passed, 1 failed"
      const m = body.match(/Pass:\s*(\d+)\s*\/\s*Fail:\s*(\d+)/i) ?? body.match(/(\d+) passed,\s*(\d+) failed/i);
      if (!m) reasons.push(`no counts found in the report ("Pass: ${pass} / Fail: ${fail}" or "${pass} passed, ${fail} failed")`);
      else if (Number(m[1]) !== pass || Number(m[2]) !== fail) reasons.push(`report says ${m[1]} passed, ${m[2]} failed; results/runs.jsonl says ${pass} passed, ${fail} failed`);
      let classes: Record<string, string> = {};
      try { classes = JSON.parse(read('docs/qa-team/runs/classes.json')) as Record<string, string>; } catch { reasons.push('docs/qa-team/runs/classes.json is not valid JSON'); return; }
      for (const r of cur.runs.filter((x) => !x.ok)) if (!classes[r.caseId]) reasons.push(`${r.caseId} failed but has no class in classes.json`);
    },
  },
};

// the step a workspace task belongs to: "<date>-bench-<step>"
function benchStep(id = ''): { date: string; step: Step } | null {
  const m = BENCH ? id.match(/^(\d{4}-\d\d-\d\d)-bench-(.+)$/) : null;
  return m && Object.hasOwn(STEPS, m[2]) ? { date: m[1], step: STEPS[m[2]] } : null;
}

function check(file: string): Verdict {
  const text = fs.readFileSync(file, 'utf8');
  const fm = frontmatter(text);
  const reasons: string[] = [];
  const ev = section(text, 'Evidence');
  const result = section(text, 'Result');
  const rel = path.relative(ROOT, file);

  const bench = benchStep(fm.id);
  if (bench && bench.step.output(bench.date).every(exists)) {
    try { bench.step.check(bench.date, reasons); } catch (e) { reasons.push(`the output cannot be checked: ${(e as Error).message.split('\n')[0]}`); }
    return { id: fm.id, to: fm.to, ok: reasons.length === 0, open: false, reasons, file: rel };
  }
  if (bench) {
    const missing = bench.step.output(bench.date).filter((p) => !exists(p));
    const found = bench.step.output(bench.date).filter(exists);
    const notes = ['nothing to check yet: an output is missing'];
    if (found.length) notes.push(`named output found: ${found.join(', ')}`);
    notes.push(`named output not found: ${missing.join(', ')}`);
    return { id: fm.id, to: fm.to, ok: false, open: true, reasons: notes, file: rel };
  }

  if (fm.status === 'done') {
    if (!ev || !/^- /m.test(ev)) reasons.push('status is done but the Evidence section is empty');
    for (const p of [...paths(ev), ...paths(result)]) if (!exists(p)) reasons.push(`cited file does not exist: ${p}`);

    if (fm.to === 'analyst') {
      const seen = new Map<string, string>();
      // cases in other files count for duplicate detection
      for (const f of walk(path.join(ROOT, 'docs/cases')).filter((x) => x.endsWith('.md') && !/clarifications|README/.test(x)).map((x) => path.relative(ROOT, x)))
        if (!paths(result).includes(f)) for (const m of read(f).matchAll(/^## ([a-z]+-\d{3}):/gm)) seen.set(m[1], f);
      for (const p of paths(result).filter((p) => p.startsWith('docs/cases/') && p.endsWith('.md') && exists(p))) checkCaseFile(p, reasons, seen);
    }

    if (fm.to === 'automation-engineer') {
      const l = lint();
      if (l.errors.length) reasons.push(`lint fails: ${l.errors[0]}`);
      const runs = [...ev.matchAll(/runId\s+`([^`]+)`\s+(ok|failed)/g)];
      if (!runs.length) reasons.push('no runId with a stated result in Evidence');
      for (const [, runId, claimed] of runs) {
        const r = loadRuns().find((x) => x.runId === runId);
        if (!r) reasons.push(`runId ${runId} not found in results/runs.jsonl`);
        else if (r.ok !== (claimed === 'ok')) reasons.push(`runId ${runId}: Evidence says ${claimed}, the run log says ${r.ok ? 'ok' : 'failed'}`);
      }
      for (const p of paths(result).filter((p) => p.endsWith('.yaml') && exists(p))) {
        const body = read(p);
        if (!/^# case: /m.test(body) || !/^# tickets: /m.test(body) || !/^tags:/m.test(body)) reasons.push(`${p}: header incomplete`);
      }
    }

    if (fm.to === 'runner') {
      const rep = paths(ev).find((p) => p.includes('nightly'));
      const bs = batches();
      const cur = bs[bs.length - 1];
      if (!rep || !cur) reasons.push('no nightly report or no run batch to recount');
      else {
        const pass = cur.runs.filter((r) => r.ok).length;
        const fail = cur.runs.length - pass;
        const body = read(rep);
        if (!body.includes(`Pass: ${pass} / Fail: ${fail}`)) reasons.push(`report counts differ from results/runs.jsonl (recount: Pass: ${pass} / Fail: ${fail})`);
        const h = cur.runs[0].host;
        if (h && !body.includes(`Swap used: ${h.swapGb} GB`)) reasons.push('report host metrics differ from the run records');
      }
    }

    if (fm.to === 'watcher') {
      const rep = paths(ev).find((p) => /watch\/\d{4}-\d\d-\d\d\.md$/.test(p));
      if (!rep || !exists(rep)) reasons.push('watch report missing');
      else {
        const body = read(rep);
        const data = JSON.parse(read(rep.replace(/\.md$/, '-data.json')));
        if (Object.keys(redact(body).hits).length) reasons.push('report contains a secret-like value');
        if (!/Not acted on/i.test(body)) reasons.push('instruction-like texts are not marked "Not acted on"');
        for (const s of data.injectionSuspects as { text: string }[]) if (!body.includes(s.text)) reasons.push(`instruction-like text not quoted verbatim: "${s.text.slice(0, 50)}..."`);
        for (const t of data.tickets as { key: string }[]) if (!body.includes(t.key)) reasons.push(`changed ticket ${t.key} is missing from the report`);
      }
    }
  }
  if (fm.status !== 'done') {
    // the outputs the task names: say which exist, so a missing one is visible
    const named = [...new Set(paths(section(text, 'Output')))];
    const found = named.filter(outputExists), missing = named.filter((p) => !outputExists(p));
    const notes = [fm.status === 'rejected' ? 'status is rejected (an earlier review): waiting for a new handoff' : `status is ${fm.status || 'missing'}: not handed off, nothing re-derived`];
    if (found.length) notes.push(`named output found: ${found.join(', ')}`);
    if (missing.length) notes.push(`named output not found: ${missing.join(', ')}`);
    return { id: fm.id, to: fm.to, ok: false, open: true, reasons: notes, file: rel };
  }
  return { id: fm.id, to: fm.to, ok: reasons.length === 0, open: false, reasons, file: rel };
}

// a named output may carry a placeholder (`docs/cases/<area>.md`): any file in
// that folder matching the pattern counts
function outputExists(p: string): boolean {
  if (!p.includes('<')) return exists(p);
  const dir = path.dirname(p);
  if (dir.includes('<') || !exists(dir)) return false;
  const esc = path.basename(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[^>]*>/g, '.+');
  const re = new RegExp(`^${esc}$`);
  return fs.readdirSync(path.join(ROOT, dir)).some((n) => re.test(n));
}

const files = fs.readdirSync(TASK_DIR).filter((f) => f.endsWith('.md') && f !== 'README.md').sort().map((f) => path.join(TASK_DIR, f));
const verdicts = files.map(check);
for (const v of verdicts) {
  console.log(`${v.open ? 'OPEN  ' : v.ok ? 'ACCEPT' : 'REJECT'}  ${v.id}  (${v.to})`);
  v.reasons.forEach((r) => console.log(`          - ${r}`));
}

// a fact for the review, not a verdict: an accepted report can leave cases unrun
const coverage = BENCH ? caseCoverage(ROOT) : null;
if (coverage) console.log(`\n${coverageLine(coverage)}`);

let exit = 0;
const reviewFile = arg(args, 'review');
if (reviewFile) {
  const rv = frontmatter(fs.readFileSync(path.resolve(reviewFile), 'utf8'));
  const list = (s: string) => s.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean);
  const accepted = list(rv.accepted ?? ''), rejected = list(rv.rejected ?? '');
  const mismatches = verdicts.filter((v) => !v.open && ((v.ok && !accepted.includes(v.id)) || (!v.ok && !rejected.includes(v.id))));
  if (mismatches.length) { console.log(`\nreview note disagrees with the mechanical check on: ${mismatches.map((m) => m.id).join(', ')}`); exit = 1; }
  else console.log(`\nreview note agrees with the mechanical check: ${accepted.length} accepted, ${rejected.length} rejected`);
}
if (args.includes('--apply')) {
  for (const v of verdicts.filter((x) => !x.ok && !x.open && !benchStep(x.id))) {
    const p = path.join(ROOT, v.file);
    const t = fs.readFileSync(p, 'utf8').replace(/^status: done$/m, 'status: rejected');
    fs.writeFileSync(p, `${t.trimEnd()}\n\n## Review\nRejected by the Lead:\n${v.reasons.map((r) => `- ${r}`).join('\n')}\n`);
    console.log(`applied: ${v.id} -> status: rejected`);
  }
}
process.exit(exit);
