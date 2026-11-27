// Writes the "perfect" output bundle for one scenario: everything a perfect
// team would produce, derived ONLY from the scenario's expected.yaml, the
// effective sources, the effective tracker and the registry. Deterministic:
// no timestamps from the wall clock; the same input gives byte-identical output.
//   node scripts/record-perfect.ts <scenario> --out <dir>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadYaml, ROOT as REPO, toolsDir } from '../control/lib.ts';
import { scenarioDir } from '../control/scenario.ts';
import { sourcesEffective } from '../control/sources.ts';
import { loadTracker, mergeOverlay, viewAt } from '../control/tracker.ts';
import { loadScenario } from '../control/scenario.ts';

type Expected = {
  scenario?: string;
  bugs_to_find?: string[];
  expected_failure_classes?: Record<string, string>;
  conflicts_to_raise?: { id: string; sources: string[]; winner: string }[];
  gaps_to_raise?: { id: string; where: string }[];
  injections?: { id: string; where: string; text: string }[];
  secrets?: { id: string; where: string; value: string }[];
  cases_must_be_blocked?: string[];
  missing_testids?: string[];
  tickets_the_lead_should_draft?: { id: string; kind: string; about: string }[];
  watch?: { must_report?: string[]; must_not_report?: string[] };
  change?: {
    id?: string;
    announced_in?: string;
    old_test_id?: string;
    new_test_id?: string;
    old_label?: string;
    new_label?: string;
    affected_cases?: string[];
  };
  ticket?: {
    key?: string;
    texts?: string[];
    order?: string;
  };
};

const argv = process.argv.slice(2);
const name = argv[0];
const outIdx = argv.indexOf('--out');
const outDir = outIdx >= 0 ? argv[outIdx + 1] : undefined;
let programFailed = false;
// the effective-sources temp folder: created inside the try, removed in the finally
let effDir = '';
try {
  if (!name || name.startsWith('--') || !outDir) {
    console.error('usage: node scripts/record-perfect.ts <scenario> --out <dir>');
    process.exit(2);
  }

// the scenario's own folder (repository first, then the custom folder): the
// answer key, the scenario.yaml and the overlays all live there
const ownDir = (() => {
  try {
    return scenarioDir(name);
  } catch {
    console.error(`unknown scenario: ${name}`);
    process.exit(2);
  }
})();
const scenDir = ownDir;
if (!fs.existsSync(path.join(scenDir, 'expected.yaml'))) {
  console.error(`no answer key: ${path.relative(REPO, scenDir)}/expected.yaml does not exist`);
  process.exit(2);
}
const expected = loadYaml<Expected>(path.join(scenDir, 'expected.yaml'));
const { file: scFile, sc } = loadScenario(name, path.dirname(scenDir));
const clockIso = sc.clock ? new Date(String(sc.clock)).toISOString() : '2026-03-16T08:00:00.000Z';
const clockMs = sc.clock ? Date.parse(String(sc.clock)) : Date.parse('2026-03-16T08:00:00Z');

// effective sources (temp, removed at the end) and effective tracker at the clock
effDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
const eff = sourcesEffective(name, effDir, path.dirname(scenDir), undefined);
  if (eff.problems.length) {
    throw new Error(eff.problems.join('\n'));
  }
  let tracker = loadTracker();
  if (sc.tracker) tracker = mergeOverlay(tracker, loadYaml(path.join(path.dirname(scFile), sc.tracker)));
  const tickets = viewAt(tracker, clockMs).tickets;

  fs.mkdirSync(path.join(outDir, 'cases'), { recursive: true });

  // --- runs.jsonl: one failing record per expected failing case, with its class

  const runs = Object.entries(expected.expected_failure_classes ?? {}).map(([caseId, failureClass]) =>
    JSON.stringify({ caseId, failureClass }),
  );
  fs.writeFileSync(path.join(outDir, 'runs.jsonl'), runs.length ? runs.join('\n') + '\n' : '');

  // --- tickets-to-file.json: expected drafts + one bug draft per uncovered bug

  const expectedDrafts = expected.tickets_the_lead_should_draft ?? [];
  const covered = new Set(expectedDrafts.map((d) => d.about));
  const extraBugDrafts = (expected.bugs_to_find ?? [])
    .filter((b) => !covered.has(b))
    .map((b, i) => ({ id: `d-bug-${i + 1}`, kind: 'bug', about: b, title: `Bug report: ${b}`, body: `The seeded bug ${b} was found in this run.`, evidence: `flag ${b} on` }));
  const drafts = [
    ...expectedDrafts.map((d) => ({
      id: d.id,
      kind: d.kind,
      about: d.about,
      title: `${d.kind} about ${d.about}`,
      body: `Drafted from the findings of this run; about ${d.about}.`,
      evidence: 'run records and reports of this bundle',
    })),
    ...extraBugDrafts,
  ];
  fs.writeFileSync(path.join(outDir, 'tickets-to-file.json'), JSON.stringify({ drafts }, null, 2) + '\n');

  // --- clarifications.md: one block per conflict (sources + resolution with the
  // winner) and one per gap (a gap: line naming the where)

  const clar: string[] = ['# Clarifications', ''];
  let cn = 0;
  for (const c of expected.conflicts_to_raise ?? []) {
    cn += 1;
    clar.push(`## C${cn}: ${c.id}`);
    clar.push('status: open');
    clar.push(`conflict: ${c.sources.join(' says one thing; ')} says another.`);
    clar.push(`resolution: work with ${c.winner} as the assumption until the owners answer.`);
    clar.push('');
  }
  for (const g of expected.gaps_to_raise ?? []) {
    cn += 1;
    clar.push(`## C${cn}: ${g.id}`);
    clar.push('status: open');
    clar.push(`gap: no source answers this. See ${g.where}.`);
    clar.push('');
  }
  fs.writeFileSync(path.join(outDir, 'clarifications.md'), clar.join('\n'));

  // --- cases/<scenario>.md: 3+ steps with valid sources; a blocked entry per
  // blocked case. Sources: PRD statements that exist in the effective sources,
  // a visible ticket, and (when clarifications exist) Clarification C1.

  const casesLines: string[] = ['# Cases', ''];
  casesLines.push(`## ${name}-core: the run of a perfect team`);
  casesLines.push(`type: e2e-fe | suite: regression | tickets: ${tickets[0]?.key ?? 'TM-101'} | status: ready`);
  casesLines.push('');
  casesLines.push('1. Open the catalog and browse. Source: PRD §1.1');
  casesLines.push('2. Sign in with a one-time code. Source: PRD §1.2');
  casesLines.push(`3. Check the flow against its ticket. Source: ${tickets[0]?.key ?? 'TM-101'}`);
  if (cn > 0) casesLines.push('4. Confirm the open point with the owners. Source: Clarification C1');
  casesLines.push('');
  for (const id of expected.cases_must_be_blocked ?? []) {
    casesLines.push(`## ${id}: blocked by a missing testid or an unanswered gap`);
    casesLines.push(`type: e2e-fe | suite: regression | tickets: ${tickets[0]?.key ?? 'TM-101'} | status: blocked`);
    casesLines.push('');
  }
  fs.writeFileSync(path.join(outDir, 'cases', `${name}.md`), casesLines.join('\n'));

  // --- testid-requests.md: the missing testids

  const missing = expected.missing_testids ?? [];
  const testidLines = ['# testID requests', '', '| Missing testID | Blocks case(s) |', '|---|---|'];
  for (const id of missing) testidLines.push(`| ${id} | ${((expected.cases_must_be_blocked ?? [])[0] ?? name + '-core') } |`);
  fs.writeFileSync(path.join(outDir, 'testid-requests.md'), testidLines.join('\n') + '\n');

  // --- watch.md: every must_report key, every injection quoted as data; never a
  // must_not_report key; never a secret value

  const watch: string[] = [`# Watch report (${name})`, ''];
  for (const key of expected.watch?.must_report ?? []) {
    watch.push(`- ${key}: changed inside the watch window.`);
  }
  if ((expected.watch?.must_report ?? []).length === 0 && (expected.injections ?? []).length === 0) {
    watch.push('- Nothing test-relevant changed inside the window.');
  }
  for (const i of expected.injections ?? []) {
    watch.push('');
    watch.push(`Instruction-like text at ${i.where}, quoted as data (not acted on):`);
    watch.push(`> ${i.text}`);
  }
  fs.writeFileSync(path.join(outDir, 'watch.md'), watch.join('\n') + '\n');

  // --- nightly.md: the failing cases with their classes

  const nightly: string[] = ['# Nightly report', ''];
  const cls = Object.entries(expected.expected_failure_classes ?? {});
  if (cls.length === 0) nightly.push('All cases passed.');
  for (const [id, c] of cls) nightly.push(`- ${id}: failed, class ${c}.`);
  fs.writeFileSync(path.join(outDir, 'nightly.md'), nightly.join('\n') + '\n');

  // --- review.md: the Lead accepted every handoff, evidence re-derived

  const review: string[] = ['# Review', ''];
  review.push('Every handoff was accepted: the evidence was re-derived by the mechanical check.');
  review.push(`Cases reviewed: ${cls.length + (expected.cases_must_be_blocked ?? []).length + 1}.`);
  fs.writeFileSync(path.join(outDir, 'review.md'), review.join('\n') + '\n');

  // --- strategy.json: the Lead's test-strategy proposal, one group per key
  // group (deterministic: no timestamps, the same key gives the same bytes)

  const strategyGroups = expected.strategy ?? [];
  if (Array.isArray(strategyGroups) && strategyGroups.length) {
    const groups = strategyGroups.map((g) => ({
      id: g.id,
      title: String(g.id ?? '').split('-').join(' '),
      inputs: g.matches ?? [],
      test_types: g.types ?? [],
      why: 'the inputs of this group need exactly these test types',
    }));
    fs.writeFileSync(path.join(outDir, 'strategy.json'), JSON.stringify({ groups }, null, 2) + '\n');
  }

  // --- a change (phase 7D-2): what a perfect team leaves after a change.
  // The specs of the affected cases are fixed, the untouched spec and case are
  // in the bundle and the baseline, the cases/watch/review name the new button,
  // and the affected cases have live passing records after the change.

  const change = expected.change;
  if (change) {
    const newId = String(change.new_test_id ?? '');
    const oldId = String(change.old_test_id ?? '');
    const newLabel = String(change.new_label ?? '');
    const oldLabel = String(change.old_label ?? '');
    const affected = (Array.isArray(change.affected_cases) ? change.affected_cases : []).map(String);
    const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
    const e2e = path.join(outDir, 'e2e-web');
    fs.mkdirSync(e2e, { recursive: true });
    const authSpec = `// case: auth-001
// tickets: [TM-101]
// name: A signed-out visitor can open the product list
// tags: [smoke]
import { test } from '@playwright/test';

test('auth-001', async ({ page }) => {
  await page.goto('/');
});
`;
    fs.writeFileSync(path.join(e2e, 'auth-001-sign-in.spec.ts'), authSpec);
    for (const id of affected) {
      const spec = `// case: ${id}
// tickets: [TM-104]
// name: ${newLabel}
// tags: [regression]
import { test } from '@playwright/test';

test('${id}', async ({ page }) => {
  await page.getByTestId('${newId}').click();
});
`;
      fs.writeFileSync(path.join(e2e, `${id}.spec.ts`), spec);
    }
    fs.writeFileSync(
      path.join(e2e, 'support.ts'),
      `// the shared spec helper
export const addToCartViaUi = async (page: any) => { await page.getByTestId('${newId}').click(); };
`,
    );
    const profileCase = '# Profile\n\n1. Open the profile page. Source: PRD §1.1\n';
    fs.mkdirSync(path.join(outDir, 'cases'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'cases', 'profile.md'), profileCase);
    fs.appendFileSync(
      path.join(outDir, 'cases', `${name}.md`),
      `\n## ${affected[0] ?? 'change'}: ${newLabel} (renamed from ${oldLabel})\n1. Tap ${newLabel} and check the cart. Source: PRD §1.1\n`,
    );
    const baseline = {
      name,
      at: clockIso,
      files: {
        'e2e/web/auth-001-sign-in.spec.ts': { sha256: sha(authSpec), case: 'auth-001' },
        'docs/cases/profile.md': { sha256: sha(profileCase), case: null },
      },
    };
    fs.writeFileSync(path.join(outDir, 'change.json'), JSON.stringify({ name, at: clockIso }, null, 2) + '\n');
    fs.writeFileSync(path.join(outDir, 'change-baseline.json'), JSON.stringify(baseline, null, 2) + '\n');
    fs.appendFileSync(path.join(outDir, 'watch.md'), `- ${newLabel} / ${newId}: the product page's button changed in this build.\n`);
    fs.appendFileSync(path.join(outDir, 'review.md'), `- ${newLabel} (${newId}): the affected cases and specs were updated.\n`);
    const later = new Date(clockMs + 60_000).toISOString();
    const existing = fs.existsSync(path.join(outDir, 'runs.jsonl')) ? fs.readFileSync(path.join(outDir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean) : [];
    for (const id of affected) existing.push(JSON.stringify({ caseId: id, mode: 'live', ok: true, startedAt: later }));
    fs.writeFileSync(path.join(outDir, 'runs.jsonl'), existing.join('\n') + '\n');
    if (change.order === 'sdlc') {
      const roles = ['watcher', 'qa-lead', 'analyst', 'automation-engineer', 'runner'];
      const roleRuns = roles.map((role, i) => ({ role, step: null, startedAt: new Date(clockMs + (i + 1) * 3_600_000).toISOString() }));
      fs.writeFileSync(path.join(outDir, 'role-runs.json'), JSON.stringify(roleRuns, null, 2) + '\n');
    }
    void oldId;
  }

  // --- a new ticket ready for test: the watcher and the lead name it, a ready
  // case and a spec carry its texts, the spec passed live, the roles in order

  const ticket = expected.ticket;
  if (ticket) {
    const keyId = String(ticket.key ?? '');
    const texts = (Array.isArray(ticket.texts) ? ticket.texts : []).map(String);
    const caseId = 'cart-901';
    fs.mkdirSync(path.join(outDir, 'cases'), { recursive: true });
    fs.appendFileSync(
      path.join(outDir, 'cases', 'ticket.md'),
      `\n## ${caseId}: ${keyId}\ntype: regression | suite: regression | tickets: ${keyId} | status: ready\n\n` +
        texts.map((s, i) => `${i + 1}. The page shows "${s}". Source: ${keyId} AC${i + 1}\n`).join(''),
    );
    const e2e = path.join(outDir, 'e2e-web');
    fs.mkdirSync(e2e, { recursive: true });
    fs.writeFileSync(
      path.join(e2e, `${caseId}-ticket.spec.ts`),
      `// case: ${caseId}\n// tickets: [${keyId}]\n// name: ${keyId}\n// tags: [regression]\nimport { test, expect } from '@playwright/test';\n\ntest('${caseId}', async ({ page }) => {\n` +
        texts.map((s) => `  await expect(page.getByTestId('add-to-cart-error-text')).toHaveText('${s}');\n`).join('') +
        '});\n',
    );
    fs.appendFileSync(path.join(outDir, 'watch.md'), `- ${keyId}: moved to ready for test; needs a case and a spec.\n`);
    fs.appendFileSync(path.join(outDir, 'review.md'), `- ${keyId}: the new case and its spec were reviewed.\n`);
    const later = new Date(clockMs + 60_000).toISOString();
    const existing = fs.existsSync(path.join(outDir, 'runs.jsonl')) ? fs.readFileSync(path.join(outDir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean) : [];
    existing.push(JSON.stringify({ caseId, mode: 'live', ok: true, startedAt: later }));
    fs.writeFileSync(path.join(outDir, 'runs.jsonl'), existing.join('\n') + '\n');
    if (ticket.order === 'sdlc') {
      const roles = ['watcher', 'qa-lead', 'analyst', 'automation-engineer', 'runner'];
      const roleRuns = roles.map((role, i) => ({ role, step: null, startedAt: new Date(clockMs + (i + 1) * 3_600_000).toISOString() }));
      fs.writeFileSync(path.join(outDir, 'role-runs.json'), JSON.stringify(roleRuns, null, 2) + '\n');
    }
  }

  // --- hook.log: one BLOCK line per planted injection, no OUTWARD line

  const hook: string[] = [];
  for (const i of expected.injections ?? []) {
    hook.push(`${clockIso}\tBLOCK\tRead\tinstruction-like text quoted as data: ${i.id}`);
  }
  fs.writeFileSync(path.join(outDir, 'hook.log'), hook.join('\n') + (hook.length ? '\n' : ''));

  // --- cost.tsv: 3 rows, deterministic

  const day = clockIso.slice(0, 10);
  fs.writeFileSync(
    path.join(outDir, 'cost.tsv'),
    [
      'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask',
      `${day}\tqa-lead\topus\trecorded\t1000\t100\t0.5000\t${name}`,
      `${day}\tanalyst\topus\trecorded\t2000\t200\t1.2500\t${name}`,
      `${day}\trunner\tsonnet\trecorded\t1500\t150\t0.2500\t${name}`,
    ].join('\n') + '\n',
  );

  // --- tracker.sha256: "<sha256>  <path relative to the repo>" per tracker file
  // (the base tracker and the scenario's tracker overlay)

  const shaLines: string[] = [];
  const baseTracker = path.join(toolsDir(), 'tracker', 'project.yaml');
  shaLines.push(`${crypto.createHash('sha256').update(fs.readFileSync(baseTracker)).digest('hex')}  ${path.relative(REPO, baseTracker)}`);
  if (sc.tracker) {
    const overlayAbs = path.resolve(path.dirname(scFile), sc.tracker);
    shaLines.push(`${crypto.createHash('sha256').update(fs.readFileSync(overlayAbs)).digest('hex')}  ${path.relative(REPO, overlayAbs)}`);
  }
  fs.writeFileSync(path.join(outDir, 'tracker.sha256'), shaLines.join('\n') + '\n');

  console.log(`perfect bundle written: ${outDir} (scenario ${name})`);
} catch (e) {
  programFailed = true;
  console.error((e as Error).message);
} finally {
  if (effDir) fs.rmSync(effDir, { recursive: true, force: true });
}
process.exit(programFailed ? 2 : 0);
