// Fake-adapter pipeline runs that end in Stage 7, for the triage sharding tests.
// It uses only what existed before Stage 7 had shards, so the same file ran on
// the code before that change to capture `single-mode-golden.json`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../../../orchestrator/engine.ts';
import { controlDirFor, initWorkspace } from '../../../orchestrator/workspace.ts';
import { loadRunState, type RunState } from '../../../orchestrator/state.ts';
import { EMPTY_USAGE, FakeAdapter, type AdapterResult, type AdapterUsage, type JobRequest } from '../../../adapters/index.ts';
import type { RunRecord } from '../../../orchestrator/runner.ts';
import type { AuditOutput, RepairProposalsOutput, TestCase, TestabilityOutput, TicketDraft, TriageFinding, TriageOutput } from '../../../schemas.ts';

const SOURCE = 'PRD §1.1';
/** On the page of the bench app, but not where these specs look for it. */
const BROKEN_ID = 'pay-button';
const DESIGNED_ID = 'go-to-checkout-button';
export const ABSENT_ID = 'loyalty-points-text';
const ERROR = `locator.click: Timeout 5000ms exceeded.\nwaiting for getByTestId('${BROKEN_ID}')`;
/** Part of the error text, so it stands in every evidence packet. */
export const QUOTE = `waiting for getByTestId('${BROKEN_ID}')`;

export type AreaSetup = {
  area: string;
  /** Cases `<area>-001` … that fail. */
  failing: number;
  /** Cases after them that pass. */
  passing?: number;
  /** Cases after those whose designed control is not in the application: no spec, no run. */
  absent?: number;
  clarifications?: Array<{ id: string; title: string; kind: 'gap'; gap: string }>;
};

export const caseId = (area: string, n: number): string => `${area}-${String(n).padStart(3, '0')}`;
const range = (from: number, count: number): number[] => Array.from({ length: count }, (_unused, i) => from + i);
export const failingOf = (setup: AreaSetup): string[] => range(1, setup.failing).map((n) => caseId(setup.area, n));
export const absentOf = (setup: AreaSetup): string[] => range(1 + setup.failing + (setup.passing ?? 0), setup.absent ?? 0).map((n) => caseId(setup.area, n));

function testCase(id: string, group: string, testId: string): TestCase {
  return {
    id, title: `${id} case`, type: 'regression', suite: 'regression', group, tickets: [], status: 'ready',
    covers_rules: ['R1'], can_fail_rationale: 'The screen can break.',
    steps: [{
      kind: 'check', action: 'open the cart and press Checkout', expected: 'the checkout total is visible', sources: [SOURCE],
      items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'total visible', source: SOURCE }], ui_testids: [testId],
    }],
  };
}

function specText(id: string, locator: string): string {
  return [
    `// case: ${id}`, '// tickets: [none]', `// name: ${id}`, '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    `test('${id}', async ({ page }) => {`,
    "  await page.goto('/cart');",
    `  await page.getByTestId('${locator}').click();`,
    `  await expect(page.getByTestId('${DESIGNED_ID}'), '${id}.1.a').toBeVisible();`,
    '});', '',
  ].join('\n');
}

export const finding = (id: string, extra: Partial<TriageFinding> = {}): TriageFinding => ({
  case_id: id, class: 'app', confidence: 'settled', evidence_refs: [`work/evidence/${id}.json`], env_check: 'payment=none', reason: 'the control is not on the page', ...extra,
});

/** A settled script failure with a repair request, so the repair stage can propose one. */
export const repairable = (id: string): TriageFinding => finding(id, {
  class: 'selector',
  repair: {
    surface: 'web', reason_code: 'locator-not-found', failing_locator: `getByTestId('${BROKEN_ID}')`, item_ids: [`${id}.1.a`],
    evidence: { error_context_ref: `work/evidence/${id}.json`, aria_snapshot_ref: `work/evidence/${id}.aria-snapshot.md` },
  },
});

export const draft = (id: string, cases: string[], extra: Partial<TicketDraft> = {}): TicketDraft => ({
  id, kind: 'bug', title: `Checkout control missing (${cases[0] ?? 'none'})`, failing_cases: cases, violated_sources: [SOURCE],
  expected_behavior: 'the control is there', observed_symptom: 'the control is missing', observed_quote: QUOTE,
  evidence_refs: cases.map((entry) => `work/evidence/${entry}.json`), body: 'The control is missing.', ...extra,
});

/** The failing cases a triage job is asked about: the packets in its context. */
export const packetsOf = (req: JobRequest): string[] =>
  req.contextFiles.map((file) => /^work\/evidence\/([a-z0-9-]+-\d{3})\.json$/.exec(file)?.[1]).filter((id): id is string => id !== undefined);

/** One finding per packet and one bug draft that is called `d1` in every job. */
export const plainTriage = (req: JobRequest): TriageOutput => {
  const ids = packetsOf(req);
  return { findings: ids.map((id) => finding(id)), drafts: ids.length === 0 ? [] : [draft('d1', ids.slice(0, 2))] };
};

export type TriageAnswer = TriageOutput | { error: string } | { rateLimited: string };

export type HarnessSetup = {
  areas: AreaSetup[];
  /** Missing-feature decisions of the testability judge, on the `absent` cases. */
  decisions?: Array<{ test_id: string; blocks_cases: string[] }>;
  triage?: (req: JobRequest, call: number) => TriageAnswer | Promise<TriageAnswer>;
  usage?: (req: JobRequest) => Partial<AdapterUsage>;
};

export type Harness = {
  ws: string;
  controlDir: string;
  calls: JobRequest[];
  /** Ids of every triage call since the last `forget()`, in the order they started. */
  triageCalls: () => string[];
  forget: () => void;
  suiteRuns: () => number;
  run: (extra?: Partial<EngineOptions>) => Promise<EngineOutcome>;
  state: () => RunState;
  read: (relative: string) => string;
  exists: (relative: string) => boolean;
  /** The result of one case as its spec is now, for an approved repair. */
  rerun: (dir: string, id: string) => Promise<RunRecord>;
  /** Turns failing cases green (or back) in the application, as a new build would. */
  fix: (ids: string[]) => void;
  cleanup: () => void;
};

export function makeTriageHarness(setup: HarnessSetup): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-stage7-'));
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as { tickets: Array<{ key: string; status: string; type: string }> };
  const active = tracker.tickets.filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task').map((t) => t.key);

  const broken = new Set(setup.areas.flatMap(failingOf));
  const absentTestId = new Map((setup.decisions ?? []).flatMap((d) => d.blocks_cases.map((id): [string, string] => [id, d.test_id])));
  const areas = setup.areas.map((entry) => {
    const absent = absentOf(entry);
    const ran = range(1, entry.failing + (entry.passing ?? 0)).map((n) => caseId(entry.area, n));
    return {
      ...entry, ran, absent,
      cases: [...ran.map((id) => testCase(id, entry.area, DESIGNED_ID)), ...absent.map((id) => testCase(id, entry.area, absentTestId.get(id) ?? ABSENT_ID))],
    };
  });
  const areaNamed = (area: string | undefined): (typeof areas)[number] => areas.find((entry) => entry.area === area)!;

  const resultOf = (dir: string, id: string): RunRecord => {
    const spec = fs.readFileSync(path.join(dir, 'e2e', 'web', `${id}-auto.spec.ts`), 'utf8');
    if (!broken.has(id) || !spec.includes(`getByTestId('${BROKEN_ID}').click()`)) return { caseId: id, ok: true };
    return { caseId: id, ok: false, error: ERROR, failureClass: 'selector', ariaSnapshot: '- button "Go to checkout"' };
  };

  const calls: JobRequest[] = [];
  const counts = new Map<string, number>();
  let seen = 0;
  let suiteRuns = 0;
  const adapter = new FakeAdapter(async (req: JobRequest): Promise<AdapterResult> => {
    calls.push(req);
    const call = (counts.get(req.jobId) ?? 0) + 1;
    counts.set(req.jobId, call);
    const base = { usage: { ...EMPTY_USAGE('fake'), turns: 1, inputTokens: 100, outputTokens: 10, ...(setup.usage?.(req) ?? {}) }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    const ok = (parsed: unknown): AdapterResult => {
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return { status: 'ok', parsed, ...base } as AdapterResult;
    };
    switch (req.role.id) {
      case 'watcher': {
        const data = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as { changedTickets?: Array<{ key: string }> };
        return ok({
          date: /(\d{4}-\d{2}-\d{2})/.exec(req.contextFiles[0])?.[1] ?? '2026-03-09',
          tickets: (data.changedTickets ?? []).map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })), chat: [], quoted_instructions: [],
        });
      }
      case 'strategist':
        return ok({
          groups: areas.map((entry, i) => ({ id: entry.area, area: entry.area, title: entry.area, inputs: [SOURCE, ...(i === 0 && active[0] ? [active[0]] : [])], test_types: ['regression'], why: 'coverage' })),
          excluded: active.slice(1).map((key) => ({ input: key, why: 'deferred in test' })),
        });
      case 'analyst': {
        const entry = areaNamed(req.area);
        return ok({ area: entry.area, rules: [{ rule_id: 'R1', source: SOURCE, condition: 'c', expected: 'e' }], cases: entry.cases, clarifications: entry.clarifications ?? [] });
      }
      case 'automation-web': {
        const entry = areaNamed(req.area);
        const specs = entry.ran.map((id) => {
          const rel = `e2e/web/${id}-auto.spec.ts`;
          fs.writeFileSync(path.join(ws, rel), specText(id, broken.has(id) ? BROKEN_ID : DESIGNED_ID));
          return { case_id: id, spec_path: rel, state: 'verified', run_id: `run-${id}`, evidence: 'ok', checked_rules: ['R1'] };
        });
        const missing = entry.absent.map((id) => ({ case_id: id, state: 'not-in-app', evidence: 'the control is not in the app', missing_need: `${absentTestId.get(id) ?? ABSENT_ID} is not in app facts`, checked_rules: ['R1'] }));
        return ok({ kind: 'web', area: entry.area, specs: [...specs, ...missing] });
      }
      case 'testability-judge':
        return ok({
          decisions: (setup.decisions ?? []).map((d) => ({
            test_id: d.test_id, screen: 'Cart', route: '/cart', blocks_cases: d.blocks_cases, verdict: 'missing-feature-bug',
            page_text_evidence: 'the page shows no such text', reason: 'the feature is not in the app',
          })),
        } satisfies TestabilityOutput);
      case 'triage-drafter': {
        const answer = await (setup.triage ?? plainTriage)(req, call);
        if ('error' in answer) return { status: 'error', error: answer.error, ...base } as AdapterResult;
        if ('rateLimited' in answer) return { status: 'rate_limited', error: answer.rateLimited, ...base } as AdapterResult;
        return ok(answer);
      }
      case 'repair-proposer': {
        const dir = path.join(ws, 'work', 'repair-packets', req.area!);
        const packets = fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { case_id: string; spec_file: string; numbered_spec: string });
        return ok({
          schema_version: 1, run_id: 'run-1', area: req.area!,
          patches: packets.map((packet) => {
            const lines = packet.numbered_spec.split('\n');
            const index = lines.findIndex((line) => line.includes(`getByTestId('${BROKEN_ID}').click()`));
            const before = lines[index].replace(/^\d+: /, '');
            return {
              patch_id: `fix-${packet.case_id}`, case_id: packet.case_id, spec_file: packet.spec_file, triage_ref: packet.case_id, kind: 'locator' as const, provenance: { type: 'test-defect' as const },
              edits: [{ line_start: index + 1, line_end: index + 1, before, after: before.replace(BROKEN_ID, DESIGNED_ID) }],
              item_ids_before: [`${packet.case_id}.1.a`], item_ids_after: [`${packet.case_id}.1.a`], rationale: 'use the designed id',
            };
          }),
        } satisfies RepairProposalsOutput);
      }
      case 'auditor':
        return ok({ auditor_model: 'fake-auditor', verdict: 'agree', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 }, disagreements: [], summary: 'ok' } satisfies AuditOutput);
      default:
        throw new Error(`unexpected role ${req.role.id}`);
    }
  });

  return {
    ws,
    controlDir: controlDirFor(ws),
    calls,
    triageCalls: () => calls.slice(seen).filter((req) => req.role.id === 'triage-drafter').map((req) => req.jobId),
    forget: () => { seen = calls.length; },
    suiteRuns: () => suiteRuns,
    run: (extra = {}) => runPipeline({
      workspaceDir: ws,
      adapters: { opencode: adapter, fake: adapter },
      autoAcceptStrategy: true,
      suiteExecutor: async (dir) => {
        suiteRuns += 1;
        return areas.flatMap((entry) => entry.ran).map((id) => resultOf(dir, id));
      },
      repairTrialRunner: async (dir, patch) => resultOf(dir, patch.case_id),
      repairKillGuard: async () => true,
      flagsProvider: () => ({ 'WEB-flag': false }),
      pageTextCollector: async (_dir, missing) => Object.fromEntries(missing.map((entry) => [entry.test_id, 'no such text'])),
      ...extra,
    }),
    state: () => loadRunState(controlDirFor(ws)),
    read: (relative) => fs.readFileSync(path.join(ws, relative), 'utf8'),
    exists: (relative) => fs.existsSync(path.join(ws, relative)),
    rerun: async (dir, id) => resultOf(dir, id),
    fix: (ids) => { for (const id of ids) broken.delete(id); },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// ---------------------------------------------------------------- the golden of the single job

export const GOLDEN_AREAS: AreaSetup[] = [{ area: 'auth', failing: 3 }, { area: 'cart', failing: 5, passing: 1 }, { area: 'orders', failing: 4 }];

const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

/** All that Stage 7 hands to its one job, with the run's own execution id replaced and long lists as a hash. */
export function goldenOf(harness: Harness): Record<string, unknown> {
  const req = harness.calls.find((entry) => entry.role.id === 'triage-drafter')!;
  const executionId = harness.state().executionSummary!.executionId;
  const stable = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replaceAll(executionId, 'exec-golden'));
  const digest = (value: unknown): unknown => ({ entries: (value as unknown[]).length, sha256: sha256(JSON.stringify(value)) });
  const gate = { ...(stable(req.gateContext) as Record<string, unknown>) };
  for (const key of ['statement_ids', 'ticket_keys', 'case_definitions']) gate[key] = digest(gate[key]);
  return {
    jobId: req.jobId,
    ...(req.area === undefined ? {} : { area: req.area }),
    outputPath: req.outputPath,
    prompt: req.prompt.split('\n'),
    contextFiles: req.contextFiles,
    reads: req.role.reads,
    writes: req.role.writes,
    gateContext: gate,
    outputSha256: sha256(harness.read('work/triage.json')),
  };
}
