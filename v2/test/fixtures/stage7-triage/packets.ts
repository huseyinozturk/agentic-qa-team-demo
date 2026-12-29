// A small project whose Stage 5 runs in packets, with one case per area that no
// draft gets to its check. Only that mode writes the list of such cases.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { EMPTY_USAGE, FakeAdapter, type AdapterResult, type JobRequest } from '../../../adapters/index.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../../../orchestrator/engine.ts';
import type { RunRecord } from '../../../orchestrator/runner.ts';
import { pinnedSpecPaths } from '../../../orchestrator/stage5/plan.ts';
import { initProjectWorkspace } from '../../../orchestrator/project-init.ts';
import type { AreaCasesOutput, CaseCheckItem, CaseStep, TestCase, TriageOutput } from '../../../schemas.ts';

const BASE_URL = 'http://127.0.0.1:4010';
/** No test runs it: the results of the specs come from `resultOf`. */
const SUPPORT = `export async function apiCall(method: string, route: string): Promise<{ status: number; body: any }> {
  const answer = await fetch(new URL(route, '${BASE_URL}'), { method });
  return { status: answer.status, body: await answer.json() };
}
`;

export type PacketRun = { ws: string; calls: JobRequest[]; run: (extra?: Partial<EngineOptions>) => Promise<EngineOutcome>; cleanup: () => void };

/** Every area has the case `<area>-001`, which never reaches its check, and `<area>-002`, which fails it. */
export function makePacketRun(areaNames: readonly string[]): PacketRun {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-stage7-packets-'));
  const project = path.join(root, 'project');
  const file = (relative: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(project, relative)), { recursive: true });
    fs.writeFileSync(path.join(project, relative), text);
  };
  const profile = {
    version: 1, project: 'field-service',
    sources: { docs: [{ path: 'docs/PRD.md', prefix: 'PRD', kind: 'prd' }], intake_mode: 'free-text', hierarchy: ['PRD'] },
    surfaces: { api: { base_url: BASE_URL, enabled: true, health_path: '/health' }, web: { base_url: BASE_URL, enabled: true } },
    target: { allow_hosts: ['127.0.0.1'], environment: 'test', routes: ['/jobs'] },
    actors: { visitor: { role: 'anonymous' } },
    domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { job: ['open', 'done'] } },
    locators: { strategy: 'semantic-first', testids: 'none', forbid: ['css', 'xpath'] },
    harness: {
      support_module: 'qa/support.ts',
      prompt_facts: {
        tracker_statuses: 'Every open ticket counts.', analyst_service_note: 'Use only the declared services.', api_helper_line: 'These are API cases: use apiCall from ./support.ts.',
        web_locator_line: 'These are web cases: find an element as a user does.', spec_forbidden_line: 'NEVER write a credential into a spec.',
      },
    },
    test_design: { method: 'test-case-design@1', enforce: false },
    automation: { mode: 'packets' },
  };
  file('docs/PRD.md', '# Jobs\n\nThe jobs page lists every open job of the day.\n');
  file('qa/support.ts', SUPPORT);
  file('qa-project.yaml', YAML.stringify(profile));
  const ws = path.join(root, 'ws');
  initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws });
  const source = (JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8')) as { statements: Array<{ id: string; text: string }> }).statements.find((entry) => entry.text.includes('lists every open job'))!.id;

  const step = (kind: CaseStep['kind'], action: string, item: Pick<CaseCheckItem, 'id' | 'kind' | 'text' | 'expected_value'>): CaseStep => ({ kind, action, expected: 'as the item says', sources: [source], items: [{ ...item, source }] }) as CaseStep;
  const testCase = (area: string, n: number): TestCase => {
    const id = `${area}-00${n}`;
    return {
      id, title: `Case ${n}`, type: 'api', suite: 'regression', group: `group-${area}`, tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'The list stays empty when the rule is broken.',
      steps: [
        step('setup', 'send GET /api/me as the dispatcher', { id: `${id}.1.a`, kind: 'setup', text: 'the dispatcher is signed in', expected_value: 'Dana Reyes' }),
        step('check', 'send GET /api/jobs', { id: `${id}.2.a`, kind: 'expectation', text: 'the list is there', expected_value: 200 }),
      ],
    };
  };
  const areas = areaNames.map((area): AreaCasesOutput => ({
    area, rules: [{ rule_id: 'R1', source, condition: 'a job is open', expected: 'the list shows it' }], cases: [testCase(area, 1), testCase(area, 2)], clarifications: [],
  }));
  const specPaths = new Map(areas.flatMap((entry) => [...pinnedSpecPaths(entry.cases)]));
  const specOf = ({ id, title }: TestCase): string => [
    `// case: ${id}`, '// tickets: [none]', `// name: ${title}`, '// tags: [regression]', "import { test, expect } from '@playwright/test';", "import { apiCall } from './support.ts';",
    `test('${id}', async () => {`, "  const me = await apiCall('GET', '/api/me');", `  expect(me.body.name, '${id}.1.a').toBe('Dana Reyes');`,
    "  const list = await apiCall('GET', '/api/jobs');", `  expect(list.status, '${id}.2.a').toBe(200);`, '});', '',
  ].join('\n');
  const resultOf = (caseId: string): RunRecord => {
    const [item, expected, received] = caseId.endsWith('-001') ? ['1.a', '"Dana Reyes"', '"Kim Novak"'] : ['2.a', '200', '500'];
    const message = `Error: ${caseId}.${item}\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: ${expected}\nReceived: ${received}`;
    return { caseId, ok: false, error: message, errors: [{ message, line: null }], failureClass: null };
  };

  const calls: JobRequest[] = [];
  const answer = (req: JobRequest): unknown => {
    const caseNamed = (id: string): TestCase => areas.flatMap((entry) => entry.cases).find((entry) => entry.id === id)!;
    if (/^automation-api-packet:/.test(req.jobId)) {
      const specs = req.role.writes.filter((entry) => entry.endsWith('.spec.ts')).map((entry) => {
        const id = [...specPaths].find(([, specPath]) => specPath === entry)![0];
        fs.writeFileSync(path.join(ws, entry), specOf(caseNamed(id)));
        return { case_id: id, spec_path: entry, missing_need: null };
      });
      return { packet_id: req.jobId.split(':')[2], specs, warning_opt_outs: [] };
    }
    if (/^automation-api-draftfix-r\d+:/.test(req.jobId)) {
      // The draft of the author again: a fix that gets no further.
      const id = req.jobId.split(':')[2];
      return { case_id: id, result: 'patched', spec_source: specOf(caseNamed(id)) };
    }
    if (req.role.id === 'strategist') return { groups: areaNames.map((area) => ({ id: `group-${area}`, area, title: area, inputs: [source], test_types: ['api'], why: 'Core path' })), excluded: [] };
    if (req.role.id === 'analyst') return areas.find((entry) => entry.area === req.area);
    if (req.role.id !== 'triage-drafter') throw new Error(`unexpected job: ${req.jobId}`);
    const failing = req.contextFiles.flatMap((entry) => /^work\/evidence\/([a-z0-9-]+-\d{3})\.json$/.exec(entry)?.[1] ?? []);
    return {
      findings: failing.map((id) => ({ case_id: id, class: 'app', confidence: 'settled', evidence_refs: [`work/evidence/${id}.json`], env_check: 'none', reason: 'The list answers with an error.' })),
      drafts: [],
    } satisfies TriageOutput;
  };
  const fake = new FakeAdapter(async (req: JobRequest): Promise<AdapterResult> => {
    calls.push(req);
    const parsed = answer(req);
    fs.rmSync(path.join(ws, req.outputPath), { force: true });
    return { status: 'ok', parsed, usage: { ...EMPTY_USAGE('fake'), inputTokens: 100, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model } as AdapterResult;
  });
  return {
    ws, calls,
    run: (extra = {}) => runPipeline({
      workspaceDir: ws, adapters: { opencode: fake, fake }, concurrency: 1, autoAcceptStrategy: true, profile: profile as never, appBuild: 'build-a', pageTextCollector: async () => ({}),
      suiteExecutor: async (_dir, selection) => (selection?.caseIds ?? [...specPaths.keys()]).map(resultOf),
      packetSpecRunner: async ({ caseId }) => resultOf(caseId),
      packetDiagnosticRunner: async () => null,
      zeroTurnBackoffMs: 0,
      ...extra,
    }),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
