// Stage 7 in shards (docs/adr/stage5-95pct-visibility-and-stage7-sharding.md, Package 1).
// Test names carry the ids of the locked Gate 0 table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../control/lib.ts';
import { SeatbeltBackend, runSandboxedCommand, type JailSpec } from '../adapters/sandbox-backend.ts';
import type { JobRequest } from '../adapters/index.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import { approveRepairProposal } from '../cli.ts';
import { loadInbox } from '../inbox.ts';
import { checkAuditGate, checkTriageGate, type TriageGateOptions } from '../orchestrator/gates.ts';
import { spendingJobs, summarizeCosts, type JobRecord, type RunState } from '../orchestrator/state.ts';
import { NOT_REACHED_FILE } from '../orchestrator/stage5/driver.ts';
import {
  MAX_TRIAGE_SHARD_CASES,
  mergeTriageShards,
  planTriageShards,
  runTriageShardStage,
  shardExecutionKey,
  shardPromptNotes,
  shardRole,
  triageModeFor,
  ungrantedPaths,
  type TriageShard,
} from '../orchestrator/triage-shards.ts';
import { buildRunReport } from '../report.ts';
import { buildOpenCodePermissions, loadRolesManifest, resolveRoleWriteScope, resolveShardReadScope } from '../roles.ts';
import { validateTriageOutput, type TestabilityDecision, type TriageOutput } from '../schemas.ts';
import {
  absentOf,
  caseId,
  draft,
  finding,
  GOLDEN_AREAS,
  goldenOf,
  makeTriageHarness,
  packetsOf,
  plainTriage,
  QUOTE,
  repairable,
  type AreaSetup,
  type Harness,
  type HarnessSetup,
} from './fixtures/stage7-triage/harness.ts';
import { makePacketRun } from './fixtures/stage7-triage/packets.ts';

type Cleanup = { after: (fn: () => void) => void };

const FIXTURES = path.join(ROOT, 'v2', 'test', 'fixtures', 'stage7-triage');
const TRIAGE = 'work/triage.json';

function harness(t: Cleanup, setup: HarnessSetup): Harness {
  const h = makeTriageHarness(setup);
  t.after(h.cleanup);
  return h;
}

function tempWorkspace(t: Cleanup): string {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-stage7-unit-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  return ws;
}

function put(ws: string, relative: string, value: unknown): void {
  fs.mkdirSync(path.dirname(path.join(ws, relative)), { recursive: true });
  fs.writeFileSync(path.join(ws, relative), typeof value === 'string' ? value : JSON.stringify(value));
}

const read = <T>(h: Harness, relative: string): T => JSON.parse(h.read(relative)) as T;
const triageOf = (h: Harness): TriageOutput => read<TriageOutput>(h, TRIAGE);
const ids = (area: string, from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_unused, i) => caseId(area, from + i));
const shardOf = (jobId: string): string => jobId.replace('triage-drafter:', '');
const shardJobs = (state: RunState): string[] => Object.keys(state.jobs).filter((jobId) => jobId.startsWith('triage-drafter:')).sort();
const pendingJobs = (state: RunState): string[] => Object.values(state.jobs).filter((job) => job.status === 'pending').map((job) => job.jobId).sort();
const draftInbox = (h: Harness): string[] => loadInbox(h.controlDir).items.map((item) => item.id).filter((id) => id.startsWith('dec-draft-')).sort();
const usageOf = (jobs: JobRecord[]): { input: number; output: number; turns: number } => ({
  input: jobs.reduce((sum, job) => sum + job.usage.inputTokens, 0),
  output: jobs.reduce((sum, job) => sum + job.usage.outputTokens, 0),
  turns: jobs.reduce((sum, job) => sum + job.usage.turns, 0),
});

/** What the engine handed a shard, read back from the request its model got. */
const requestOf = (h: Harness, shardId: string): JobRequest => h.calls.findLast((req) => req.jobId === `triage-drafter:${shardId}`)!;

/** Today's reopened set of one approved repair in `cart`, before any shard. */
const REOPENED_TODAY = ['auditor:cart', 'auditor:triage', 'repair-proposer:cart', 'triage-drafter'];
/** Triage that asks for a repair of `cart-001` and calls every other failure a defect. */
const withRepair = (req: JobRequest): TriageOutput => {
  const answer = plainTriage(req);
  return { ...answer, findings: answer.findings.map((entry) => (entry.case_id === 'cart-001' ? repairable('cart-001') : entry)) };
};
const approve = (h: Harness, id = 'cart-001'): Promise<unknown> => approveRepairProposal(h.ws, `dec-repair-fix-${id}`, { executor: h.rerun });

const decision = (testId: string, cases: string[]): TestabilityDecision => ({
  test_id: testId, screen: 'Cart', route: '/cart', blocks_cases: cases, verdict: 'missing-feature-bug', page_text_evidence: 'no such text', reason: 'not in the app',
});
const areaCases = (area: string, count: number, clarifications: string[] = []): Parameters<typeof planTriageShards>[0]['areas'][number] => ({
  area,
  cases: ids(area, 1, count).map((id) => ({ id }) as never),
  clarifications: clarifications.map((id) => ({ id, title: id, kind: 'conflict' as const })),
});
const plan = (over: Partial<Parameters<typeof planTriageShards>[0]>): TriageShard[] =>
  planTriageShards({ areas: [], failingCases: [], missingFeatures: [], notReached: [], maxCases: MAX_TRIAGE_SHARD_CASES, ...over });

// ---------------------------------------------------------------- mode and plan

test('G0-P1-01: 12 failures in 3 areas run as the single job, byte-identical to the code before shards', async (t) => {
  const h = harness(t, { areas: GOLDEN_AREAS });
  const result = await h.run();
  assert.equal(result.status, 'awaiting_decision', result.message);
  assert.equal(h.state().triage_mode, 'single');
  assert.deepEqual(h.triageCalls(), ['triage-drafter']);
  assert.equal(h.state().jobs['triage-drafter'].aggregates, undefined);
  assert.equal(h.exists('work/triage-shards'), false, 'nothing of the shards is written');
  assert.equal(`${JSON.stringify(goldenOf(h), null, 2)}\n`, fs.readFileSync(path.join(FIXTURES, 'single-mode-golden.json'), 'utf8'));

  const { reads, writes, ...granted } = loadRolesManifest().roles['triage-drafter'];
  const { reads: usedReads, writes: usedWrites, ...used } = requestOfSingle(h).role;
  assert.deepEqual(used, granted, 'only the folder of the shards is left out of the role');
  assert.deepEqual([...(usedReads as string[]), 'work/triage-shards/'], reads);
  assert.deepEqual([...usedWrites, 'work/triage-shards/'], writes);
});
const requestOfSingle = (h: Harness): JobRequest => h.calls.find((req) => req.jobId === 'triage-drafter')!;

test('the mode depends on the number of failing cases alone', () => {
  assert.equal(MAX_TRIAGE_SHARD_CASES, 20);
  assert.deepEqual([0, 20, 21].map((n) => triageModeFor(n, MAX_TRIAGE_SHARD_CASES)), ['single', 'single', 'sharded']);
});

test('G0-P1-02: 21 failures in 2 areas run as one job per area, and the record of the stage sums them up', async (t) => {
  const h = harness(t, { areas: [{ area: 'orders', failing: 10 }, { area: 'cart', failing: 11 }] });
  const result = await h.run();
  assert.equal(result.status, 'awaiting_decision', result.message);
  const state = h.state();
  assert.equal(state.triage_mode, 'sharded');
  assert.deepEqual(h.triageCalls().sort(), ['triage-drafter:cart', 'triage-drafter:orders']);
  const rollUp = state.jobs['triage-drafter'];
  assert.deepEqual(rollUp.aggregates, ['triage-drafter:cart', 'triage-drafter:orders']);
  assert.deepEqual([rollUp.status, rollUp.outputPath, rollUp.executionId], ['done', TRIAGE, state.executionSummary!.executionId]);
  assert.match(rollUp.outputHash!, /^[a-f0-9]{64}$/);
  assert.deepEqual(triageOf(h).findings.map((entry) => entry.case_id), [...ids('cart', 1, 11), ...ids('orders', 1, 10)]);

  // The later stages see one triage and nothing of the shards.
  const auditor = h.calls.find((req) => req.jobId === 'auditor:triage')!;
  assert.doesNotMatch(JSON.stringify([auditor.role, auditor.prompt, auditor.contextFiles]), /triage-shards/);
  const report = buildRunReport(h.ws);
  assert.equal(report.security.failingCasesWithoutTriage.count, 0);

  // A resume with nothing new asks no model and keeps the verify stamp's input as it was.
  h.forget();
  const before = h.read(TRIAGE);
  await h.run();
  assert.deepEqual([h.triageCalls(), h.read(TRIAGE), h.suiteRuns()], [[], before, 1]);
});

test('G0-P1-03: 45 failures of one area split by sorted case id into parts of at most 20', async (t) => {
  const failing = ids('cart', 1, 45);
  const parts = plan({ areas: [areaCases('cart', 45)], failingCases: [...failing].reverse() });
  assert.deepEqual(parts.map((shard) => [shard.shardId, shard.caseIds]), [['cart.1', ids('cart', 1, 20)], ['cart.2', ids('cart', 21, 40)], ['cart.3', ids('cart', 41, 45)]]);

  const h = harness(t, { areas: [{ area: 'cart', failing: 45 }] });
  assert.equal((await h.run()).status, 'awaiting_decision');
  assert.deepEqual(h.state().jobs['triage-drafter'].aggregates, ['triage-drafter:cart.1', 'triage-drafter:cart.2', 'triage-drafter:cart.3']);
  assert.deepEqual(['cart.1', 'cart.2', 'cart.3'].map((id) => packetsOf(requestOf(h, id)).length), [20, 20, 5]);
  assert.deepEqual(draftInbox(h), ['dec-draft-cart.1.d1', 'dec-draft-cart.2.d1', 'dec-draft-cart.3.d1']);
});

test('a split area gives every decision, clarification and failing case to exactly one part', () => {
  const parts = plan({
    areas: [areaCases('cart', 46, ['C2', 'C1'])], failingCases: ids('cart', 1, 45),
    missingFeatures: [decision('late', ['cart-046', 'cart-030', 'cart-044']), decision('unrun', ['cart-046'])],
  });
  assert.deepEqual(parts.map((shard) => shard.missingFeatures.map((d) => d.test_id)), [['unrun'], ['late'], []]);
  assert.deepEqual(parts.map((shard) => shard.clarifications), [['C1', 'C2'], [], []]);
  assert.deepEqual(parts.flatMap((shard) => shard.caseIds), ids('cart', 1, 45));
});

test('areas without a failure get a shard only for their own clarification or decision; no order of the input matters', () => {
  const input = {
    areas: [areaCases('orders', 2), areaCases('auth', 2, ['C1']), areaCases('cart', 2), areaCases('search', 2)],
    failingCases: ['search-002', 'search-001'], missingFeatures: [decision('x', ['cart-001', 'cart-002'])],
  };
  const parts = plan(input);
  assert.deepEqual(parts.map((shard) => shard.shardId), ['auth', 'cart', 'search'], 'orders has nothing for triage');
  assert.deepEqual(plan({ ...input, areas: [...input.areas].reverse(), failingCases: [...input.failingCases].reverse() }), parts);
});

test('G0-P1-04: a missing-feature decision that blocks cases of two areas goes to global.0 and to no area', async (t) => {
  const areas: AreaSetup[] = [{ area: 'cart', failing: 11, absent: 2 }, { area: 'orders', failing: 10, absent: 1 }];
  const [cartOne, cartTwo] = absentOf(areas[0]);
  const spanning = { test_id: 'loyalty-points-text', blocks_cases: [cartOne, ...absentOf(areas[1])] };
  const own = { test_id: 'gift-wrap-toggle', blocks_cases: [cartTwo] };
  const h = harness(t, { areas, decisions: [spanning, own] });
  const result = await h.run();
  assert.equal(result.status, 'awaiting_decision', result.message);
  const slice = (shardId: string): string[] => read<{ decisions: TestabilityDecision[] }>(h, `work/triage-shards/${shardId}/testability.json`).decisions.map((d) => d.test_id);
  assert.deepEqual([slice('cart'), slice('orders'), slice('global.0')], [['gift-wrap-toggle'], [], ['loyalty-points-text']]);
  assert.deepEqual(h.state().jobs['triage-drafter'].aggregates, ['triage-drafter:cart', 'triage-drafter:global.0', 'triage-drafter:orders']);
  assert.ok(![...(requestOf(h, 'global.0').role.reads as string[])].some((file) => file.startsWith('work/cases/')), 'the global shard opens no case file');
});

test('the global shard may open the failing cases its decisions block, and owns no finding for them', () => {
  const [cart, global, orders] = plan({ areas: [areaCases('cart', 2), areaCases('orders', 2)], failingCases: ['cart-001', 'orders-001'], missingFeatures: [decision('x', ['cart-001', 'orders-002'])] });
  assert.deepEqual([cart.shardId, global.shardId, orders.shardId], ['cart', 'global.0', 'orders']);
  assert.deepEqual([global.caseIds, global.evidenceCaseIds, global.area], [[], ['cart-001'], null]);
  assert.deepEqual([cart.missingFeatures, orders.missingFeatures], [[], []]);
  // A failing case that no area defines any more is not lost.
  assert.deepEqual(plan({ failingCases: ['gone-001'] }).map((shard) => [shard.shardId, shard.caseIds, shard.evidenceCaseIds]), [['global.0', ['gone-001'], ['gone-001']]]);
});

test('G0-P1-18: a case that no draft reached is listed only in the slice of its own area', async (t) => {
  const p = makePacketRun(['cart', 'orders']);
  t.after(p.cleanup);
  const result = await p.run({ toStage: 'triage', maxTriageShardCases: 1 });
  assert.equal(result.status, 'completed', result.message);
  assert.deepEqual([result.state.triage_mode, result.state.executionSummary!.failingCases], ['sharded', ['cart-002', 'orders-002']]);
  assert.deepEqual(result.state.notReached!.cases.map((entry) => entry.case_id), ['cart-001', 'orders-001']);

  const file = (relative: string): string => fs.readFileSync(path.join(p.ws, relative), 'utf8');
  const shared = JSON.parse(file(NOT_REACHED_FILE)) as { cases: Array<{ case_id: string }> };
  for (const area of ['cart', 'orders']) {
    const slice = JSON.parse(file(`work/triage-shards/${area}/not-reached.json`)) as { untrusted: boolean; total: number; cases: unknown[] };
    assert.deepEqual([slice.untrusted, slice.total, slice.cases], [true, 1, shared.cases.filter((entry) => entry.case_id === `${area}-001`)]);
    const req = p.calls.find((entry) => entry.jobId === `triage-drafter:${area}`)!;
    assert.match(req.prompt, new RegExp(`Evidence packets: work/evidence/${area}-002\\.json, work/triage-shards/${area}/not-reached\\.json\\n`));
    assert.ok((req.role.reads as string[]).includes(`work/triage-shards/${area}/not-reached.json`));
    assert.doesNotMatch(JSON.stringify([req.prompt, req.role, req.contextFiles]), /stage5-not-reached/, 'the list of all areas is for no shard');
  }

  // The same with a global shard, and with an area that has nothing else for triage.
  const parts = plan({
    areas: [areaCases('a', 2), areaCases('b', 2), areaCases('c', 1)], failingCases: ['a-001', 'b-001'], missingFeatures: [decision('x', ['a-002', 'b-002'])],
    notReached: ['a-002', 'b-002', 'c-001', 'gone-001'].map((id) => ({ case_id: id, check_not_reached: 'x' })),
  });
  assert.deepEqual(parts.map((shard) => [shard.shardId, shard.notReached.map((entry) => entry.case_id)]), [['a', ['a-002']], ['b', ['b-002']], ['global.0', []]]);
  const role = loadRolesManifest().roles['triage-drafter'];
  assert.deepEqual(parts.map((shard) => (shardRole(role, shard).reads as string[]).filter((entry) => entry.includes('not-reached'))), [['work/triage-shards/a/not-reached.json'], ['work/triage-shards/b/not-reached.json'], []]);
});

// ---------------------------------------------------------------- confinement

test('G0-P1-05: a shard cannot open evidence of another area, because its role does not grant it', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }] });
  await h.run();
  const { role, contextFiles, area } = requestOf(h, 'cart');
  assert.deepEqual([role.id, area], ['triage-drafter', 'cart']);
  assert.deepEqual([...(role.reads as string[])].sort(), [
    'inputs/env-capabilities.json', 'inputs/environment.json', 'inputs/source-hierarchy.md', 'inputs/tracker/all-tickets.json',
    'work/cases/cart.json', 'work/triage-shards/cart/testability.json', 'work/watch.json',
    ...ids('cart', 1, 11).flatMap((id) => [`work/evidence/${id}.json`, `work/evidence/${id}.aria-snapshot.md`]),
  ].sort());
  assert.deepEqual(role.writes, ['work/triage-shards/cart/triage.json']);
  assert.ok((role.reads as string[]).every((file) => !file.endsWith('/') && !file.includes('*')), 'exact files only');
  assert.deepEqual(contextFiles, role.reads);

  const scope = resolveShardReadScope(h.ws, role, { area });
  const root = fs.realpathSync(h.ws);
  assert.deepEqual(scope.readSubpaths, []);
  assert.ok(scope.readLiterals.includes(path.join(root, 'work/evidence/cart-001.json')));
  for (const foreign of ['work/evidence/orders-001.json', 'work/cases/orders.json', 'work/testability.json', 'work/triage-shards/orders/triage.json', TRIAGE]) {
    assert.ok(!scope.readLiterals.includes(path.join(root, foreign)), foreign);
  }
  const { read: readRules, write: writeRules } = buildOpenCodePermissions(role, area).permission as { read: Record<string, string>; write: Record<string, string> };
  assert.deepEqual([readRules['*'], readRules['work/evidence/cart-001.json'], readRules['work/evidence/orders-001.json'], readRules['work/evidence/**']], ['deny', 'allow', undefined, undefined]);
  assert.deepEqual(Object.entries(writeRules).filter(([, rule]) => rule === 'allow').map(([file]) => file), ['work/triage-shards/cart/triage.json']);
});

test('G0-P1-05 (real Seatbelt): the jail of a shard denies the evidence of another area', async (t) => {
  const backend = new SeatbeltBackend();
  if (process.platform !== 'darwin' || !backend.isAvailable()) {
    t.skip('Seatbelt is unavailable on this host');
    return;
  }
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }] });
  await h.run();
  const { role, area } = requestOf(h, 'cart');
  const base = fs.realpathSync(path.dirname(h.ws));
  const ws = path.join(base, 'ws');
  const jobTmp = path.join(base, 'job-tmp');
  const home = path.join(base, 'ws.control', 'opencode-runtime', 'job');
  for (const dir of [jobTmp, home]) fs.mkdirSync(dir, { recursive: true });
  const reads = resolveShardReadScope(ws, role, { area });
  const writes = resolveRoleWriteScope(ws, role, { area });
  const job: JailSpec = {
    kind: 'agent', workspaceDir: ws, controlDir: path.join(base, 'ws.control'), jobTmpDir: jobTmp, opencodeHomeDir: home, repoRoot: ROOT,
    readSubpaths: reads.readSubpaths, readLiterals: reads.readLiterals, writeSubpaths: writes.writeSubpaths, writeLiterals: writes.writeLiterals, networkMode: 'none', cwd: ws,
  };
  const probe = String.raw`
const fs = require('node:fs');
const out = {};
const attempt = (name, act) => { try { act(); out[name] = 'ok'; } catch (e) { out[name] = e.code || String(e); } };
const at = (file) => process.argv[1] + '/' + file;
attempt('own', () => fs.readFileSync(at('work/evidence/cart-001.json')));
attempt('foreign', () => fs.readFileSync(at('work/evidence/orders-001.json')));
attempt('foreignCases', () => fs.readFileSync(at('work/cases/orders.json')));
attempt('allDecisions', () => fs.readFileSync(at('work/testability.json')));
attempt('ownOutput', () => fs.writeFileSync(at('work/triage-shards/cart/triage.json'), '{}'));
attempt('ownSlice', () => fs.writeFileSync(at('work/triage-shards/cart/testability.json'), '{}'));
attempt('foreignOutput', () => fs.writeFileSync(at('work/triage-shards/orders/triage.json'), '{}'));
attempt('merged', () => fs.writeFileSync(at('work/triage.json'), '{}'));
process.stdout.write(JSON.stringify(out));
`;
  const result = await runSandboxedCommand(backend, job, process.execPath, ['-e', probe, ws], { PATH: '/usr/bin:/bin', HOME: path.join(jobTmp, 'home'), TMPDIR: jobTmp }, { timeoutMs: 60_000, graceMs: 1_000 });
  const out = JSON.parse(result.stdout) as Record<string, string>;
  assert.deepEqual([out.own, out.ownOutput], ['ok', 'ok']);
  for (const denied of ['foreign', 'foreignCases', 'allDecisions', 'ownSlice', 'foreignOutput', 'merged']) assert.equal(out[denied], 'EPERM', denied);
});

test('no job gets the folder of the shards as a whole, not even with the role of the manifest', (t) => {
  const ws = fs.realpathSync(tempWorkspace(t));
  const role = loadRolesManifest().roles['triage-drafter'];
  assert.ok((role.reads as string[]).includes('work/triage-shards/') && role.writes.includes('work/triage-shards/'));
  const read = resolveShardReadScope(ws, role);
  const write = resolveRoleWriteScope(ws, role);
  const { permission } = buildOpenCodePermissions(role);
  assert.doesNotMatch(JSON.stringify([read, write, permission]), /triage-shards/);
  assert.deepEqual(write, { writeSubpaths: [], writeLiterals: [path.join(ws, TRIAGE)] });
  // A shard still gets its own files there.
  const own = shardRole(role, plan({ areas: [areaCases('cart', 1)], failingCases: ['cart-001'] })[0]);
  assert.deepEqual(resolveRoleWriteScope(ws, own).writeLiterals, [path.join(ws, 'work/triage-shards/cart/triage.json')]);
  assert.ok(resolveShardReadScope(ws, own).readLiterals.includes(path.join(ws, 'work/triage-shards/cart/testability.json')));
});

test('a shard may only narrow its role: a role without the grant stops the stage before any call', async (t) => {
  const role = loadRolesManifest().roles['triage-drafter'];
  const [shard] = plan({ areas: [areaCases('cart', 1)], failingCases: ['cart-001'] });
  assert.deepEqual(ungrantedPaths(role, shardRole(role, shard)), []);
  assert.deepEqual(ungrantedPaths(role, { ...role, reads: ['work/evidence/../../secret.json', 'inputs/docs/PRD.md'], writes: ['work/triage-shards/../audit.json'] }), ['work/evidence/../../secret.json', 'inputs/docs/PRD.md', 'work/triage-shards/../audit.json']);

  const manifest = structuredClone(loadRolesManifest());
  const old = manifest.roles['triage-drafter'];
  old.reads = (old.reads as string[]).filter((entry) => entry !== 'work/triage-shards/');
  old.writes = [TRIAGE];
  const h = harness(t, { areas: [{ area: 'cart', failing: 21 }] });
  const result = await h.run({ manifest });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /role triage-drafter does not grant what its shards need: .*work\/triage-shards\/cart\.1\/triage\.json/);
  assert.deepEqual([h.triageCalls(), h.exists(TRIAGE)], [[], false]);
});

// ---------------------------------------------------------------- the gate of a shard

type ShardGate = (output: TriageOutput) => string[];

/** A workspace with one failing case in each of two areas, and the gate of the shard `cart`. */
function shardGate(t: Cleanup): { ws: string; options: TriageGateOptions; gate: ShardGate; merged: ShardGate } {
  const ws = tempWorkspace(t);
  for (const id of ['cart-001', 'orders-001']) put(ws, `work/evidence/${id}.json`, { execution_id: 'exec-1', error_context: QUOTE });
  for (const file of ['cart/testability', 'cart/not-reached', 'orders/triage']) put(ws, `work/triage-shards/${file}.json`, { decisions: [] });
  put(ws, 'work/testability.json', { decisions: [] });
  const shared: TriageGateOptions = {
    currentExecutionId: 'exec-1', caseDefinitions: ['cart-001', 'orders-001'].map((id) => ({ id, type: 'regression', steps: [] }) as never), requireObservedQuote: true, statementIds: ['PRD §1.1'], ticketKeys: [],
  };
  const [cart] = plan({ areas: [areaCases('cart', 1), areaCases('orders', 1)], failingCases: ['cart-001', 'orders-001'], notReached: [{ case_id: 'cart-001', check_not_reached: 'x' }] });
  const options = { ...shared, readScope: shardRole(loadRolesManifest().roles['triage-drafter'], cart).reads as string[], shardCaseIds: cart.evidenceCaseIds };
  return {
    ws, options,
    gate: (output) => checkTriageGate(output, cart.caseIds, ws, options).errors,
    merged: (output) => checkTriageGate(output, ['cart-001', 'orders-001'], ws, shared).errors,
  };
}

test('G0-P1-06: a draft that cites evidence of a case of another shard is refused', (t) => {
  const { gate, merged } = shardGate(t);
  const own = [finding('cart-001')];
  assert.deepEqual(gate({ findings: own, drafts: [draft('d1', ['cart-001'])] }), []);
  for (const ref of ['work/evidence/orders-001.json', './work//evidence/orders-001.json#error', 'work/evidence/orders-001.aria-snapshot.md']) {
    const foreign = { findings: own, drafts: [draft('d1', ['cart-001'], { evidence_refs: ['work/evidence/cart-001.json', ref] })] };
    assert.ok(gate(foreign).includes(`draft d1 cites evidence of orders-001, which is not a failing case of this triage shard: ${ref}`), ref);
  }
  // Without the shard options the same draft passes: this check is new and only for shards.
  assert.deepEqual(merged({ findings: [...own, finding('orders-001')], drafts: [draft('d1', ['cart-001'], { evidence_refs: ['work/evidence/orders-001.json'] })] }), []);
});

test('G0-P1-07: a draft that names a failing case of another shard is refused', (t) => {
  const { gate } = shardGate(t);
  const errors = gate({ findings: [finding('cart-001')], drafts: [draft('d1', ['cart-001', 'orders-001'], { evidence_refs: ['work/evidence/cart-001.json'] })] });
  assert.deepEqual(errors, ['draft d1 names orders-001, which is not a failing case of this triage shard']);
});

test('a shard writes no finding for another shard, and cites neither the list of cases that did not run nor a file of another shard', (t) => {
  const { gate } = shardGate(t);
  assert.ok(gate({ findings: [finding('cart-001'), finding('orders-001')], drafts: [] }).some((error) => error.includes('finding orders-001 is for a case that another part of the triage owns')));
  assert.deepEqual(gate({ findings: [], drafts: [] }), ['failing case cart-001 missing from triage findings']);
  const cites = (ref: string): string[] => gate({ findings: [finding('cart-001', { evidence_refs: ['work/evidence/cart-001.json', ref] })], drafts: [] });
  assert.deepEqual(cites('work/triage-shards/cart/testability.json'), []);
  assert.deepEqual(cites('work/triage-shards/cart/not-reached.json'), ['finding cart-001 cites work/triage-shards/cart/not-reached.json, which is context only and no evidence']);
  assert.match(cites('work/triage-shards/orders/triage.json').join(), /not a case id, a check item id or a file in triage-drafter's reads/);
  assert.match(cites('work/testability.json').join(), /not a case id, a check item id or a file in triage-drafter's reads/);
});

const GAP = 'No source says how long a cart is kept.';
/** A question of the case file that no failing case shows. */
const question = (over: Partial<TriageOutput['drafts'][number]> = {}): TriageOutput['drafts'][number] =>
  draft('q1', [], { kind: 'clarification', title: 'How long is a cart kept?', clarification_id: 'C1', violated_sources: [], observed_quote: GAP, evidence_refs: ['work/cases/cart.json'], ...over });

test('review, quotes: what a source leaves open grounds a clarification without a failing case, and never a bug', (t) => {
  const { ws, gate, merged } = shardGate(t);
  put(ws, 'work/cases/cart.json', {
    area: 'cart', rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'a cart is opened', expected: 'the cart shows its total' }], cases: [{ id: 'cart-001', title: 'The cart shows its total', steps: [] }],
    clarifications: [{ id: 'C1', title: 'Cart lifetime', kind: 'gap', gap: GAP }],
  });
  put(ws, 'work/watch.json', { date: '2026-03-09', tickets: [{ key: 'TCK-7', group: 'needs-decision', summary: 'Decide the lifetime of a cart', next_step: 'Ask the owner' }], chat: [], quoted_instructions: [] });
  put(ws, 'inputs/tracker/all-tickets.json', { tickets: [{ key: 'TCK-7', summary: 'Carts vanish over night' }] });
  put(ws, 'work/testability.json', { decisions: [decision('x', ['cart-001'])] });
  put(ws, 'work/triage-shards/cart/testability.json', { decisions: [decision('x', ['cart-001'])] });
  const say = (one: TriageOutput['drafts'][number]): string[] => gate({ findings: [finding('cart-001')], drafts: [one] });
  const notFound = (one: TriageOutput['drafts'][number]): string[] => [`draft ${one.id} observed_quote not found in its cited evidence: "${one.observed_quote}"`];

  for (const one of [
    question(),
    question({ observed_quote: 'Decide the lifetime of a cart', evidence_refs: ['work/watch.json'] }),
    question({ observed_quote: 'Carts vanish over night', evidence_refs: ['inputs/tracker/all-tickets.json'] }),
  ]) {
    assert.deepEqual(say(one), [], one.evidence_refs[0]);
    assert.deepEqual(merged({ findings: [finding('cart-001'), finding('orders-001')], drafts: [one] }), [], 'the gate of the whole says the same');
    // The same text proves nothing about the application.
    for (const wrong of [
      { ...one, kind: 'bug' as const, ticket_key: 'TCK-7' },
      { ...one, kind: 'bug' as const, failing_cases: ['cart-001'] },
      { ...one, kind: 'env-note' as const, service_mode: 'payment=none' },
      { ...one, failing_cases: ['cart-001'] },
    ]) assert.deepEqual(say(wrong), notFound(wrong), `${wrong.kind} ${wrong.failing_cases.length} ${one.evidence_refs[0]}`);
  }
  // Only the clarifications of the case file, not what its rules and cases expect, and only of a file that the draft cites.
  for (const wrong of [
    question({ observed_quote: 'the cart shows its total' }), question({ observed_quote: 'The cart shows its total' }), question({ evidence_refs: ['work/watch.json'] }), question({ observed_quote: 'Carts are kept for ever.' }),
  ]) assert.deepEqual(say(wrong), notFound(wrong), wrong.observed_quote);
  assert.deepEqual(say(question({ observed_quote: '' })), ['draft q1 must include observed_quote']);
  // A case file of another area is not even open to the part.
  put(ws, 'work/cases/orders.json', { clarifications: [{ id: 'C1', gap: GAP }] });
  assert.match(say(question({ evidence_refs: ['work/cases/orders.json'] })).join(), /a file in triage-drafter's reads[\s\S]*observed_quote not found/);

  // The page text of a decision was observed, so every kind of draft may quote it. What the judge says about it was not.
  const feature = (over: object = {}) => draft('f1', [], { ticket_key: 'TCK-7', observed_quote: 'no such text', evidence_refs: ['work/triage-shards/cart/testability.json'], ...over });
  assert.deepEqual([say(feature()), say(feature({ kind: 'clarification' })), say(feature({ failing_cases: ['cart-001'] }))], [[], [], []]);
  assert.deepEqual(merged({ findings: [finding('cart-001'), finding('orders-001')], drafts: [feature({ evidence_refs: ['work/testability.json'] })] }), []);
  assert.deepEqual(say(feature({ observed_quote: 'not in the app' })), notFound(feature({ observed_quote: 'not in the app' })));
  assert.match(say(feature({ evidence_refs: ['work/triage-shards/orders/testability.json'] })).join(), /observed_quote not found/);
});

test('review, prompts: a part is told to leave its drafts empty only when it has nothing to draft for', () => {
  const EMPTY = /leave drafts\[\] empty/;
  const areas = [areaCases('auth', 1, ['C1']), areaCases('cart', 1), areaCases('orders', 1)];
  const parts = plan({ areas, failingCases: ['cart-001'], missingFeatures: [decision('spanning', ['auth-001', 'orders-001']), decision('own', ['orders-001'])] });
  assert.deepEqual(parts.map((shard) => shard.shardId), ['auth', 'cart', 'global.0', 'orders']);
  const [auth, cart, global, orders] = parts.map(shardPromptNotes);
  for (const notes of [auth, cart, global, orders]) assert.doesNotMatch(notes, EMPTY);
  assert.match(auth, /draft only for: C1\.\n.*failing_cases \[\]\. It cites .*work\/cases\/auth\.json, work\/watch\.json or inputs\/tracker\/all-tickets\.json/);
  for (const [notes, id] of [[global, 'global.0'], [orders, 'orders']]) assert.ok(notes.includes(`cites work/triage-shards/${id}/testability.json, and its observed_quote is copied exactly from the page_text_evidence`), id);
  assert.doesNotMatch(cart, /page_text_evidence|all-tickets/, 'a part with failures alone reads what it read before');
  assert.match(cart, /- Leave out a draft that you cannot ground in a packet of this part\.$/);
  // Nothing plans such a part today. It still must not be asked for a draft that its gate refuses.
  const bare = shardPromptNotes({ ...parts[0], clarifications: [] });
  assert.match(bare, EMPTY);
});

test('review: a part that has only a clarification, and one that has only a missing feature, hand in drafts that pass every gate', async (t) => {
  // More failures than one part explains, all in `cart`; nothing fails in `auth` and in `orders`.
  const areas: AreaSetup[] = [{ area: 'cart', failing: 21 }, { area: 'auth', failing: 0, passing: 1, absent: 1, clarifications: [{ id: 'C1', title: 'Cart lifetime', kind: 'gap', gap: GAP }] }, { area: 'orders', failing: 0, passing: 1, absent: 1 }];
  const spanning = { test_id: 'loyalty-points-text', blocks_cases: [...absentOf(areas[1]), ...absentOf(areas[2])] };
  const pageText = 'the page shows no such text';
  const h = harness(t, {
    areas, decisions: [spanning],
    triage: (req) => {
      const slice = `work/triage-shards/${shardOf(req.jobId)}/testability.json`;
      if (req.jobId === 'triage-drafter:auth') return { findings: [], drafts: [question({ evidence_refs: ['work/cases/auth.json'] })] };
      if (req.jobId !== 'triage-drafter:global.0') return plainTriage(req);
      return { findings: [], drafts: [
        draft('f1', [], { kind: 'clarification', observed_quote: pageText, evidence_refs: [slice] }),
        draft('f2', [], { ticket_key: 'TCK-7', observed_quote: pageText, evidence_refs: [slice] }),
      ] };
    },
  });
  const result = await h.run();
  assert.equal(result.status, 'awaiting_decision', result.message);
  assert.deepEqual(h.triageCalls().sort(), ['triage-drafter:auth', 'triage-drafter:cart.1', 'triage-drafter:cart.2', 'triage-drafter:global.0'], 'every first answer passed its gate');
  assert.deepEqual([packetsOf(requestOf(h, 'auth')), packetsOf(requestOf(h, 'global.0'))], [[], []]);
  const drafts = new Map(triageOf(h).drafts.map((entry) => [entry.id, entry]));
  assert.deepEqual([...drafts.keys()], ['auth.q1', 'cart.1.d1', 'cart.2.d1', 'global.0.f1', 'global.0.f2']);
  assert.deepEqual([drafts.get('auth.q1')!.clarification_id, drafts.get('auth.q1')!.observed_quote], ['C1', GAP]);
  assert.deepEqual(['global.0.f1', 'global.0.f2'].map((id) => drafts.get(id)!.evidence_refs), [['work/testability.json'], ['work/testability.json']], 'nobody later needs a file of a part');
  assert.deepEqual(draftInbox(h), [...drafts.keys()].map((id) => `dec-draft-${id}`));
  const { executionId, failingCases } = h.state().executionSummary!;
  assert.deepEqual(checkTriageGate(triageOf(h), failingCases, h.ws, { currentExecutionId: executionId, requireObservedQuote: true }).errors, []);
});

test('review: a part that calls a clarification a bug is sent back, and the stage does not pass with it', async (t) => {
  const h = harness(t, {
    areas: [{ area: 'cart', failing: 21 }, { area: 'auth', failing: 0, passing: 1, clarifications: [{ id: 'C1', title: 'Cart lifetime', kind: 'gap', gap: GAP }] }],
    triage: (req) => (req.jobId === 'triage-drafter:auth' ? { findings: [], drafts: [question({ kind: 'bug', ticket_key: 'TCK-7', evidence_refs: ['work/cases/auth.json'] })] } : plainTriage(req)),
  });
  const result = await h.run();
  assert.equal(result.status, 'failed');
  assert.match(result.message, /draft q1 observed_quote not found in its cited evidence/);
  assert.equal(h.exists(TRIAGE), false);
});

test('validate_output tells a shard what its gate will say', async (t) => {
  const wrong = (req: JobRequest): TriageOutput => ({
    findings: packetsOf(req).map((id) => finding(id)),
    drafts: [draft('d1', ['orders-001', 'cart-001'], { evidence_refs: ['work/evidence/cart-001.json', 'work/evidence/orders-001.json'] })],
  });
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }], triage: (req, call) => (req.area === 'cart' && call === 1 ? wrong(req) : plainTriage(req)) });
  await h.run();
  const [first, second] = h.calls.filter((req) => req.jobId === 'triage-drafter:cart');
  assert.ok(second, 'the gate sent the first answer back');
  assert.deepEqual([first.gateContext!.failed_cases, first.gateContext!.read_scope], [ids('cart', 1, 11), first.role.reads]);
  put(h.ws, first.outputPath, wrong(first));
  const verdict = await runValidateOutput({ ...first, role: first.role.id } as never);
  assert.equal(verdict.ok, false);
  for (const error of verdict.errors) assert.ok(second.prompt.includes(error), error);
  assert.equal(verdict.errors.length, 3, verdict.errors.join('\n'));
});

test('G0-P1-08: without a read scope the gate reports what it reported before shards, on every day10 fixture', (t) => {
  type Golden = { workspaces: Array<Record<string, string>>; opts: TriageGateOptions[]; calls: Array<{ raw: unknown; failing: string[]; opts: number; workspace: number; errors: string[] }> };
  const golden = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'gate-golden.json'), 'utf8')) as Golden;
  const workspaces = golden.workspaces.map((files) => {
    const ws = tempWorkspace(t);
    for (const [file, text] of Object.entries(files)) put(ws, file, text);
    return ws;
  });
  assert.equal(golden.calls.length, 31);
  assert.ok(golden.calls.some((call) => call.errors.some((error) => error.includes("triage-drafter's reads (inputs/environment.json"))), 'the scope is printed in some of them');
  for (const [i, call] of golden.calls.entries()) {
    const result = checkTriageGate(call.raw, call.failing, workspaces[call.workspace], golden.opts[call.opts]);
    assert.deepEqual([result.ok, result.errors], [call.errors.length === 0, call.errors], `call ${i}`);
  }
});

// ---------------------------------------------------------------- merge

test('G0-P1-09: two shards that both call a draft d1 merge into two drafts and two inbox items', async (t) => {
  const h = harness(t, { areas: [{ area: 'a', failing: 11 }, { area: 'b', failing: 10 }] });
  const result = await h.run();
  assert.equal(result.status, 'awaiting_decision', result.message);
  const merged = triageOf(h);
  assert.deepEqual(merged.drafts.map((entry) => entry.id), ['a.d1', 'b.d1']);
  const state = h.state();
  assert.deepEqual(checkTriageGate(merged, state.executionSummary!.failingCases, h.ws, { currentExecutionId: state.executionSummary!.executionId, requireObservedQuote: true }).errors, []);
  assert.deepEqual(draftInbox(h), ['dec-draft-a.d1', 'dec-draft-b.d1']);
});

test('the merge renames a draft id wherever the shard means the draft, and touches nothing else', () => {
  const output: TriageOutput = {
    findings: [finding('cart-001', { reason: 'See draft d-1 and finding:d-1, not d-10, d-1.json, x/d-1 or bad-1. Login broke.' })],
    drafts: [
      draft('d-1', ['cart-001'], { title: 'Same cause as d-2.', body: 'drafts d-2, d-1; draft login; login page', observed_quote: 'waiting for d-1', clarification_id: 'C1' }),
      draft('d-2', ['cart-001'], { body: 'Follows "d-1". Case cart-001, clarification C1, TCK-7.' }),
      draft('login', ['cart-001'], { clarification_id: 'd-1' }),
      draft('C1', ['cart-001'], { body: 'draft C1 is about C1; finding:C1' }),
      draft('TCK-7', ['cart-001']),
    ],
  };
  const { merged, errors } = mergeTriageShards([{ shardId: 'cart.2', output }], ['cart-001'], ['cart-001', 'TCK-7']);
  assert.deepEqual(errors, []);
  assert.equal(merged.findings[0].reason, 'See draft cart.2.d-1 and finding:cart.2.d-1, not d-10, d-1.json, x/d-1 or bad-1. Login broke.');
  const [one, two, login, clarification] = merged.drafts;
  assert.deepEqual(merged.drafts.map((entry) => entry.id), ['cart.2.d-1', 'cart.2.d-2', 'cart.2.login', 'cart.2.C1', 'cart.2.TCK-7']);
  assert.deepEqual([one.title, one.body], ['Same cause as cart.2.d-2.', 'drafts cart.2.d-2, cart.2.d-1; draft cart.2.login; login page']);
  assert.deepEqual([one.observed_quote, one.clarification_id], ['waiting for d-1', 'C1'], 'a quote stays what was observed, and C1 is a clarification of the area');
  assert.equal(two.body, 'Follows "cart.2.d-1". Case cart-001, clarification C1, TCK-7.');
  assert.equal(login.clarification_id, 'cart.2.d-1');
  assert.equal(clarification.body, 'draft cart.2.C1 is about C1; finding:C1');
  assert.equal(output.drafts[0].id, 'd-1', 'the answer of the shard stays as it is');
});

test('a reference to a slice becomes one to the shared file, or goes when the slice is empty, so nobody later needs a file of a shard', async (t) => {
  const slice = 'work/triage-shards/cart/testability.json';
  const output = {
    findings: [finding('cart-001', { evidence_refs: ['work/evidence/cart-001.json', `./${slice}:4`, slice], reason: `by ${slice}` })],
    drafts: [draft('d1', ['cart-001'], { evidence_refs: [`${slice}#x`, 'work/evidence/cart-001.json'] })],
  };
  const { merged } = mergeTriageShards([{ shardId: 'cart', output, hasDecisions: true }], ['cart-001']);
  assert.deepEqual(merged.findings[0].evidence_refs, ['work/evidence/cart-001.json', 'work/testability.json']);
  assert.deepEqual(merged.drafts[0].evidence_refs, ['work/testability.json', 'work/evidence/cart-001.json']);
  assert.doesNotMatch(JSON.stringify(merged), /triage-shards/);

  // In a run: the gate of a shard takes such a reference, so the gate of the merged output has to take what became of it.
  const citing = (req: JobRequest): TriageOutput => {
    const { findings, drafts } = plainTriage(req);
    const more = (refs: string[]): string[] => [...refs, `work/triage-shards/${shardOf(req.jobId)}/testability.json`];
    return { findings: findings.map((entry) => ({ ...entry, evidence_refs: more(entry.evidence_refs) })), drafts: drafts.map((entry) => ({ ...entry, evidence_refs: more(entry.evidence_refs) })) };
  };
  const none = harness(t, { areas: [{ area: 'cart', failing: 21 }], triage: citing });
  const plainRun = await none.run();
  assert.equal(plainRun.status, 'awaiting_decision', plainRun.message);
  assert.deepEqual(triageOf(none).findings[0].evidence_refs, ['work/evidence/cart-001.json']);
  // No shared file at all, as when Stage 4 only ever ran for a range of the API role.
  const without = harness(t, { areas: [{ area: 'cart', failing: 21 }], triage: citing });
  await without.run({ toStage: 'execution' });
  fs.rmSync(path.join(without.ws, 'work/testability.json'));
  const laterRun = await without.run({ fromStage: 'triage' });
  assert.equal(laterRun.status, 'awaiting_decision', laterRun.message);
  assert.deepEqual([without.exists('work/testability.json'), triageOf(without).findings[0].evidence_refs], [false, ['work/evidence/cart-001.json']]);
  const areas: AreaSetup[] = [{ area: 'cart', failing: 20, absent: 1 }, { area: 'orders', failing: 1 }];
  const some = harness(t, { areas, decisions: [{ test_id: 'loyalty-points-text', blocks_cases: absentOf(areas[0]) }], triage: citing });
  const decidedRun = await some.run();
  assert.equal(decidedRun.status, 'awaiting_decision', decidedRun.message);
  assert.deepEqual([triageOf(some).findings[0], triageOf(some).findings[20]].map((entry) => entry.evidence_refs), [['work/evidence/cart-001.json', 'work/testability.json'], ['work/evidence/orders-001.json']]);
});

test('the merge refuses a case with two findings, one with none, a repeated draft id and an answer that is no triage', () => {
  const one = (shardId: string, cases: string[], drafts: string[] = []): { shardId: string; output: unknown } => ({ shardId, output: { findings: cases.map((id) => finding(id)), drafts: drafts.map((id) => draft(id, ['cart-001'])) } });
  const errorsOf = (parts: Array<{ shardId: string; output: unknown }>, failing: string[]): string[] => mergeTriageShards(parts, failing).errors;
  assert.deepEqual(errorsOf([one('b', ['cart-001']), one('a', ['cart-001'])], ['cart-001']), ['failing case cart-001 has a finding in shard a and in shard b']);
  assert.deepEqual(errorsOf([one('a', ['cart-001'])], ['cart-002', 'cart-001']), ['failing case cart-002 has no finding in any shard']);
  assert.deepEqual(errorsOf([one('a', ['cart-001'], ['1.d1']), one('a.1', [], ['d1'])], ['cart-001']), ['draft id a.1.d1 is not unique after the merge']);
  assert.deepEqual(errorsOf([{ shardId: 'a', output: null }], []), ['shard a: triage output must be an object']);
});

test('the merge sorts findings by case and keeps the drafts of a shard in the order of that shard', () => {
  const { merged, errors } = mergeTriageShards([
    { shardId: 'b', output: { findings: [finding('cart-002')], drafts: [draft('d2', ['cart-002']), draft('d1', ['cart-002'])] } },
    { shardId: 'a', output: { findings: [finding('cart-003'), finding('cart-001')], drafts: [draft('d1', ['cart-001'])] } },
  ], ['cart-001', 'cart-002', 'cart-003']);
  assert.deepEqual(errors, []);
  assert.deepEqual(merged.findings.map((entry) => entry.case_id), ['cart-001', 'cart-002', 'cart-003']);
  assert.deepEqual(merged.drafts.map((entry) => entry.id), ['a.d1', 'b.d2', 'b.d1']);
});

test('G0-P1-11: the order in which the shards finish does not change one byte of the merged triage', async (t) => {
  const areas: AreaSetup[] = [{ area: 'auth', failing: 8 }, { area: 'cart', failing: 9 }, { area: 'orders', failing: 7 }];
  const finishing = async (order: string[]): Promise<{ text: string; finished: string[] }> => {
    const finished: string[] = [];
    const h = harness(t, {
      areas,
      triage: async (req) => {
        const rank = order.indexOf(req.area!);
        while (finished.length < rank) await new Promise((resolve) => setTimeout(resolve, 2));
        finished.push(req.area!);
        return plainTriage(req);
      },
    });
    assert.equal((await h.run({ concurrency: 3 })).status, 'awaiting_decision');
    return { text: h.read(TRIAGE), finished };
  };
  const one = await finishing(['orders', 'auth', 'cart']);
  const two = await finishing(['cart', 'orders', 'auth']);
  assert.deepEqual([one.finished, two.finished], [['orders', 'auth', 'cart'], ['cart', 'orders', 'auth']]);
  assert.equal(one.text, two.text);
});

// ---------------------------------------------------------------- failures and pauses

test('G0-P1-10: a shard that exhausts its retries fails the stage, and there is no triage at all', async (t) => {
  const h = harness(t, {
    areas: [{ area: 'a', failing: 11 }, { area: 'b', failing: 10 }],
    triage: (req) => (req.area === 'b' ? { findings: [], drafts: [] } : plainTriage(req)),
  });
  const result = await h.run();
  assert.equal(result.status, 'failed');
  assert.match(result.message, /job triage-drafter:b failed gate after 3 attempt\(s\): failing case b-001 missing from triage findings/);
  assert.equal(h.triageCalls().filter((jobId) => jobId === 'triage-drafter:b').length, 3);
  assert.equal(h.exists(TRIAGE), false);
  const { jobs } = h.state();
  assert.deepEqual([jobs['triage-drafter'].status, jobs['triage-drafter:a'].status, jobs['triage-drafter:b'].status], ['failed', 'done', 'failed']);
  assert.ok(!h.calls.some((req) => req.role.id === 'auditor'), 'no later stage runs');
});

test('a merged triage that fails the full gate stops the stage, also over a triage that was there', async (t) => {
  const ws = tempWorkspace(t);
  put(ws, 'work/evidence/cart-001.json', { execution_id: 'exec-1', error_context: QUOTE });
  put(ws, TRIAGE, { findings: [], drafts: [] });
  const state = { version: 2, stage: 'triage', jobs: {}, updatedAt: '' } as RunState;
  const outcome = await runTriageShardStage({
    workspaceDir: ws, state, role: loadRolesManifest().roles['triage-drafter'], shards: plan({ areas: [areaCases('cart', 1)], failingCases: ['cart-001'] }),
    failingCases: ['cart-001'], executionId: 'exec-1', caseExecutions: { 'cart-001': 'exec-1' }, gateOptions: { currentExecutionId: 'exec-1', requireObservedQuote: true }, sourceFiles: [],
    isCurrent: () => false,
    // An answer that the gate of the shard never saw, as after an edit of its file.
    runAll: async (jobs) => {
      assert.equal(fs.existsSync(path.join(ws, TRIAGE)), false, 'the earlier triage is gone before any shard runs');
      return jobs.map((job) => ({ job, outcome: { kind: 'done', value: { findings: [finding('cart-001')], drafts: [draft('d1', ['cart-001'], { observed_quote: 'never seen' })] } } }));
    },
    save: () => {}, onNewOutput: () => assert.fail('nothing new was written'),
  });
  assert.ok(outcome.kind === 'failed');
  assert.match(outcome.reason, /merged triage of 1 shard\(s\) failed its gate: draft cart\.d1 observed_quote not found/);
  assert.equal(fs.existsSync(path.join(ws, TRIAGE)), false);
  assert.equal(state.jobs['triage-drafter'].status, 'failed');
});

test('the token cap of the role counts all shards together; a pause merges nothing, and a higher cap goes on with the rest', async (t) => {
  const h = harness(t, { areas: [{ area: 'a', failing: 7 }, { area: 'b', failing: 7 }, { area: 'c', failing: 7 }], usage: (req) => (req.role.id === 'triage-drafter' ? { inputTokens: 600, outputTokens: 0 } : {}) });
  const cap = (role_token_cap: number): Parameters<Harness['run']>[0] => ({ concurrency: 1, budgetOverride: { role_token_cap } });
  const paused = await h.run(cap(1_000));
  assert.equal(paused.status, 'paused_budget', paused.message);
  assert.match(paused.message, /role triage-drafter token cap reached: 1200 >= 1000/);
  assert.deepEqual([h.triageCalls(), h.exists(TRIAGE)], [['triage-drafter:a', 'triage-drafter:b'], false]);
  h.forget();
  assert.equal((await h.run(cap(100_000))).status, 'awaiting_decision');
  assert.deepEqual(h.triageCalls(), ['triage-drafter:c']);
  assert.equal(triageOf(h).findings.length, 21);
});

test('a rate limit of one shard pauses the stage and keeps the finished ones', async (t) => {
  let limited = true;
  const h = harness(t, { areas: [{ area: 'a', failing: 11 }, { area: 'b', failing: 10 }], triage: (req) => (req.area === 'b' && limited ? { rateLimited: 'try later' } : plainTriage(req)) });
  const paused = await h.run({ concurrency: 1 });
  assert.deepEqual([paused.status, paused.message, h.exists(TRIAGE)], ['paused_rate_limit', 'try later', false]);
  assert.equal(h.state().jobs['triage-drafter'].status, 'paused_rate_limit');
  limited = false;
  h.forget();
  assert.equal((await h.run()).status, 'awaiting_decision');
  assert.deepEqual(h.triageCalls(), ['triage-drafter:b']);
});

test('G0-P1-15: a run killed after 1 of 3 shards runs only the other 2 when it resumes', async (t) => {
  let killed = true;
  const h = harness(t, {
    areas: [{ area: 'a', failing: 7 }, { area: 'b', failing: 7 }, { area: 'c', failing: 7 }],
    triage: (req) => {
      if (req.area !== 'a' && killed) throw new Error('killed');
      return plainTriage(req);
    },
  });
  await assert.rejects(h.run({ concurrency: 1 }), /killed/);
  assert.deepEqual([h.state().jobs['triage-drafter:a'].status, h.exists(TRIAGE)], ['done', false]);
  killed = false;
  h.forget();
  assert.equal((await h.run()).status, 'awaiting_decision');
  assert.deepEqual(h.triageCalls().sort(), ['triage-drafter:b', 'triage-drafter:c']);
  assert.equal(h.suiteRuns(), 1);
});

// ---------------------------------------------------------------- repair approval

test('G0-P1-12: a repair approved in one area reopens the set of today and the shard of that area only', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }], triage: withRepair });
  const first = await h.run();
  assert.equal(first.status, 'awaiting_decision', first.message);
  const orders = structuredClone(h.state().jobs['triage-drafter:orders']);
  const inbox = draftInbox(h);
  await approve(h);
  assert.deepEqual(pendingJobs(h.state()), [...REOPENED_TODAY, 'triage-drafter:cart'].sort());

  h.forget();
  const second = await h.run();
  assert.equal(second.status, 'awaiting_decision', second.message);
  assert.deepEqual(h.triageCalls(), ['triage-drafter:cart']);
  const state = h.state();
  assert.deepEqual(state.jobs['triage-drafter:orders'].usage, orders.usage, 'no token for the other area');
  assert.deepEqual([state.triage_mode, state.executionSummary!.failingCases.length], ['sharded', 20], 'the mode stays, although 20 failures alone would run as one job');
  assert.deepEqual(triageOf(h).findings.map((entry) => entry.case_id), [...ids('cart', 2, 11), ...ids('orders', 1, 10)]);
  assert.deepEqual(draftInbox(h), inbox, 'the drafts keep their ids');
  assert.deepEqual([state.jobs['triage-drafter'].reopenCount, state.jobs['triage-drafter'].lastReopenReason], [1, 'repair-approved']);
});

test('G0-P1-13: the same repair in the single mode reopens exactly the set of today', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 2 }, { area: 'orders', failing: 1 }], triage: withRepair });
  await h.run();
  await approve(h);
  assert.deepEqual(pendingJobs(h.state()), REOPENED_TODAY);
  h.forget();
  await h.run();
  assert.deepEqual([h.triageCalls(), shardJobs(h.state())], [['triage-drafter'], []]);
});

test('G0-P1-14: a new execution id of the run leaves a shard alone whose own cases did not run again', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }], triage: withRepair });
  await h.run();
  const before = h.state();
  await approve(h);
  h.forget();
  await h.run();
  const after = h.state();
  assert.notEqual(after.executionSummary!.executionId, before.executionSummary!.executionId);
  assert.equal(after.executionSummary!.caseExecutions!['orders-001'], before.executionSummary!.executionId);
  assert.equal(after.jobs['triage-drafter:orders'].shardExecutionKey, before.jobs['triage-drafter:orders'].shardExecutionKey);
  assert.notEqual(after.jobs['triage-drafter:cart'].shardExecutionKey, before.jobs['triage-drafter:cart'].shardExecutionKey);
  assert.equal(after.jobs['triage-drafter'].executionId, after.executionSummary!.executionId, 'the record of the stage belongs to the new execution');
  assert.ok(!h.triageCalls().includes('triage-drafter:orders'));

  const [shard] = plan({ areas: [areaCases('cart', 2)], failingCases: ['cart-002', 'cart-001'] });
  const key = shardExecutionKey(shard, { 'cart-001': 'x', 'cart-002': 'y', 'orders-001': 'z' });
  assert.equal(shardExecutionKey(shard, { 'orders-001': 'other', 'cart-002': 'y', 'cart-001': 'x' }), key);
  assert.notEqual(shardExecutionKey(shard, { 'cart-001': 'x', 'cart-002': 'x' }), key);
});

test('a shard whose case ran again is asked again, even if nothing it reads changed', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }] });
  await h.run();
  const file = path.join(h.controlDir, 'state.json');
  const state = h.state();
  state.jobs['triage-drafter:cart'].shardExecutionKey = 'another execution';
  fs.writeFileSync(file, JSON.stringify(state));
  h.forget();
  await h.run();
  assert.deepEqual(h.triageCalls(), ['triage-drafter:cart']);
  assert.equal(h.state().jobs['triage-drafter:cart'].lastReopenReason, 'execution-id');
});

test('a repair reopens global.0 only when a decision there blocks a case of the repaired area', async (t) => {
  const run = async (blocking: string[]): Promise<string[]> => {
    const areas: AreaSetup[] = [{ area: 'cart', failing: 11, absent: 1 }, { area: 'orders', failing: 5, absent: 1 }, { area: 'search', failing: 5, absent: 1 }];
    const h = harness(t, { areas, decisions: [{ test_id: 'loyalty-points-text', blocks_cases: areas.filter((entry) => blocking.includes(entry.area)).flatMap(absentOf) }, ...areas.filter((entry) => !blocking.includes(entry.area)).map((entry) => ({ test_id: 'gift-wrap-toggle', blocks_cases: absentOf(entry) }))], triage: withRepair });
    const first = await h.run();
    assert.equal(first.status, 'awaiting_decision', first.message);
    await approve(h);
    return pendingJobs(h.state()).filter((jobId) => jobId.startsWith('triage-drafter:'));
  };
  assert.deepEqual(await run(['cart', 'orders']), ['triage-drafter:cart', 'triage-drafter:global.0']);
  assert.deepEqual(await run(['orders', 'search']), ['triage-drafter:cart']);
});

test('a part that a repair makes superfluous leaves the plan and keeps what it spent', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 21 }, { area: 'orders', failing: 1 }], triage: withRepair });
  await h.run();
  assert.deepEqual(shardJobs(h.state()), ['triage-drafter:cart.1', 'triage-drafter:cart.2', 'triage-drafter:orders']);
  await approve(h);
  h.forget();
  assert.equal((await h.run()).status, 'awaiting_decision');
  const { jobs } = h.state();
  assert.deepEqual(h.triageCalls(), ['triage-drafter:cart']);
  assert.deepEqual(jobs['triage-drafter'].aggregates, ['triage-drafter:cart', 'triage-drafter:orders']);
  assert.deepEqual(['cart.1', 'cart.2'].map((id) => [jobs[`triage-drafter:${id}`].status, jobs[`triage-drafter:${id}`].usage.turns]), [['skipped', 1], ['skipped', 1]]);
  assert.equal(usageOf(spendingJobs(h.state()).filter((job) => job.role === 'triage-drafter')).turns, h.calls.filter((req) => req.role.id === 'triage-drafter').length, 'every call is counted once');
});

// ---------------------------------------------------------------- usage and other executions

test('G0-P1-16: the report counts every shard once and has no row for the record that sums them up', async (t) => {
  const tokens: Record<string, number> = { a: 1_000, b: 200, c: 30 };
  const h = harness(t, {
    areas: [{ area: 'a', failing: 7 }, { area: 'b', failing: 7 }, { area: 'c', failing: 7 }],
    usage: (req) => (req.role.id === 'triage-drafter' ? { inputTokens: tokens[req.area!], outputTokens: 1, costUsd: tokens[req.area!] / 1_000 } : {}),
  });
  await h.run();
  const state = h.state();
  const triageJobs = spendingJobs(state).filter((job) => job.role === 'triage-drafter');
  assert.deepEqual(triageJobs.map((job) => job.jobId).sort(), ['triage-drafter:a', 'triage-drafter:b', 'triage-drafter:c']);
  assert.deepEqual(usageOf(triageJobs), { input: 1_230, output: 3, turns: 3 });
  const rollUp = state.jobs['triage-drafter'];
  assert.deepEqual([rollUp.usage.inputTokens, rollUp.usage.outputTokens, rollUp.usage.costUsd], [1_230, 3, 1.23]);

  const others = spendingJobs(state).filter((job) => job.role !== 'triage-drafter');
  const costs = summarizeCosts(state);
  assert.equal(costs.totalInputTokens, 1_230 + usageOf(others).input);
  assert.deepEqual([costs.byRole['triage-drafter'].jobs, costs.byRole['triage-drafter'].turns, costs.byRole['triage-drafter'].costUsd], [3, 3, 1.23]);
  const rows = buildRunReport(h.ws).jobs.filter((row) => row.role === 'triage-drafter');
  assert.deepEqual(rows.map((row) => [row.jobId, row.area, row.inputTokens]), [['triage-drafter:a', 'a', 1_000], ['triage-drafter:b', 'b', 200], ['triage-drafter:c', 'c', 30]]);
});

test('a new execution of the suite chooses the mode again, and no earlier triage call is lost or counted twice', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }] });
  const triageTurns = (): number => usageOf(spendingJobs(h.state()).filter((job) => job.role === 'triage-drafter')).turns;
  const calls = (): number => h.calls.filter((req) => req.role.id === 'triage-drafter').length;
  await h.run();
  assert.equal(h.state().triage_mode, 'sharded');

  h.fix(ids('cart', 1, 5));
  await h.run({ flagsProvider: () => ({ 'WEB-flag': true }) });
  let state = h.state();
  assert.deepEqual([state.triage_mode, h.suiteRuns(), state.jobs['triage-drafter'].aggregates], ['single', 2, undefined]);
  assert.deepEqual(shardJobs(state).map((jobId) => state.jobs[jobId].status), ['skipped', 'skipped']);
  assert.equal(triageTurns(), calls());

  // Back to shards: what the one job spent moves to a record of its own.
  const again = await h.run({ maxTriageShardCases: 8, flagsProvider: () => ({ 'WEB-flag': false }) });
  assert.equal(again.status, 'awaiting_decision', again.message);
  state = h.state();
  assert.equal(state.triage_mode, 'sharded');
  assert.deepEqual([state.jobs['triage-drafter-earlier'].status, state.jobs['triage-drafter-earlier'].skipReason, state.jobs['triage-drafter-earlier'].usage.turns], ['skipped', 'replaced-by-shards', 1]);
  assert.deepEqual(state.jobs['triage-drafter'].aggregates, ['triage-drafter:cart', 'triage-drafter:orders.1', 'triage-drafter:orders.2'], 'a lowered limit also bounds the parts');
  assert.equal(triageTurns(), calls());

  // Nothing fails any more: no triage, and the sum of the shards does not become a job of its own.
  h.fix([...ids('cart', 1, 11), ...ids('orders', 1, 10)]);
  await h.run({ flagsProvider: () => ({ 'WEB-flag': true }) });
  state = h.state();
  assert.deepEqual([state.jobs['triage-drafter'].status, state.jobs['triage-drafter'].usage.turns], ['skipped', 0]);
  assert.ok(shardJobs(state).every((jobId) => state.jobs[jobId].status === 'skipped'));
  assert.deepEqual(triageOf(h), { findings: [], drafts: [] });
  assert.equal(triageTurns(), calls());
});

test('a run that starts after Stage 7 takes the merged triage, and refuses one that was edited', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 11 }, { area: 'orders', failing: 10 }] });
  assert.equal((await h.run({ toStage: 'triage' })).status, 'completed');
  const audited = await h.run({ onlyStage: 'audit' });
  assert.equal(audited.status, 'completed', audited.message);
  assert.ok(h.calls.some((req) => req.jobId === 'auditor:triage'));
  put(h.ws, TRIAGE, { findings: [], drafts: [] });
  const refused = await h.run({ onlyStage: 'audit' });
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, /work\/triage\.json/);
  // Stage 7 itself repairs the file from the shards it already has.
  h.forget();
  assert.equal((await h.run({ onlyStage: 'triage' })).status, 'completed');
  assert.deepEqual([h.triageCalls(), triageOf(h).findings.length], [[], 21]);
});

test('only a positive whole number limits the cases of a shard', async (t) => {
  const h = harness(t, { areas: [{ area: 'cart', failing: 1 }] });
  for (const maxTriageShardCases of [0, -1, 1.5, Number.NaN]) await assert.rejects(h.run({ maxTriageShardCases }), /maxTriageShardCases must be a positive integer/);
  assert.equal(h.calls.length, 0);
});

// ---------------------------------------------------------------- scale

test('G0-P1-17: 250 failures in 32 areas', async (t) => {
  // 45 in cart, and 205 in 31 other areas.
  const others = Array.from({ length: 31 }, (_unused, i): AreaSetup => ({ area: `area-${String(i + 1).padStart(2, '0')}`, failing: i < 19 ? 7 : 6, ...(i < 2 ? { absent: 1 } : {}) }));
  const areas: AreaSetup[] = [...others, { area: 'cart', failing: 45 }];
  assert.deepEqual([areas.length, areas.reduce((sum, entry) => sum + entry.failing, 0)], [32, 250]);
  const decisions = [{ test_id: 'loyalty-points-text', blocks_cases: others.slice(0, 2).flatMap(absentOf) }];
  const shards = ['cart.1', 'cart.2', 'cart.3', 'global.0', ...others.map((entry) => entry.area)].sort();
  /** Shards wait a different time in every run, by a fixed mix of their id and the seed. */
  const shuffled = (seed: number, stopAfter = Number.POSITIVE_INFINITY): { setup: HarnessSetup; finished: string[]; revive: () => void } => {
    const finished: string[] = [];
    let limit = stopAfter;
    return {
      finished,
      revive: () => { limit = Number.POSITIVE_INFINITY; },
      setup: {
        areas, decisions,
        usage: (req) => (req.role.id === 'triage-drafter' ? { inputTokens: 100 + packetsOf(req).length, outputTokens: 7 } : {}),
        triage: async (req) => {
          const mix = [...req.jobId].reduce((sum, char) => (sum * 31 + char.charCodeAt(0) * seed) % 9_973, seed);
          await new Promise((resolve) => setTimeout(resolve, mix % 12));
          if (finished.length >= limit) throw new Error('killed');
          finished.push(shardOf(req.jobId));
          return withRepair(req);
        },
      },
    };
  };

  const one = shuffled(3);
  const h = harness(t, one.setup);
  const result = await h.run({ concurrency: 6 });
  assert.equal(result.status, 'awaiting_decision', result.message);
  let state = h.state();
  assert.deepEqual(state.jobs['triage-drafter'].aggregates!.map(shardOf), shards);
  const text = h.read(TRIAGE);

  // The second run is killed half way, and only what was not finished runs again.
  const two = shuffled(7, 12);
  const other = harness(t, two.setup);
  await assert.rejects(other.run({ concurrency: 6 }), /killed/);
  const done = [...two.finished];
  assert.equal(other.exists(TRIAGE), false);
  two.revive();
  other.forget();
  assert.equal((await other.run({ concurrency: 6 })).status, 'awaiting_decision');
  assert.deepEqual(other.triageCalls().map(shardOf).sort(), shards.filter((id) => !done.includes(id)));
  assert.notDeepEqual(two.finished, one.finished, 'the shards finished in another order');
  assert.equal(other.read(TRIAGE), text, 'byte-identical');

  const merged = triageOf(h);
  assert.deepEqual(validateTriageOutput(merged).errors, []);
  assert.deepEqual(checkTriageGate(merged, state.executionSummary!.failingCases, h.ws, { currentExecutionId: state.executionSummary!.executionId, requireObservedQuote: true }).errors, []);
  assert.equal(merged.findings.length, 250);
  assert.equal(new Set(merged.drafts.map((entry) => entry.id)).size, 34, 'one draft of every shard with a failure, and no two with one id');
  const claims = merged.findings.length + merged.drafts.length;
  const audit = (disagreements: object[]): string[] => checkAuditGate(
    { auditor_model: 'fake', verdict: disagreements.length === 0 ? 'agree' : 'flag', summary: 'ok', disagreements, checks_performed: { cases_checked: 0, specs_checked: 0, findings_checked: claims } },
    { scope: 'triage', expectedFindings: claims, workspaceDir: h.ws },
  ).errors;
  assert.deepEqual(audit([]), []);
  // The auditor can name a draft by its merged id, the dots included.
  const against = (target: string): object => ({ id: 'a-1', severity: 'high', category: 'triage-consistency', target_ref: `finding:${target}`, evidence_quote: QUOTE, reason: 'x', suggested_fix: 'x' });
  assert.deepEqual(audit([against('cart.2.d1')]), []);
  assert.match(audit([against('cart.9.d1')]).join(), /finding:cart\.9\.d1/);

  const triageJobs = spendingJobs(state).filter((job) => job.role === 'triage-drafter');
  assert.deepEqual(usageOf(triageJobs), { input: 35 * 100 + 250, output: 35 * 7, turns: 35 });
  assert.equal(state.jobs['triage-drafter'].usage.inputTokens, 35 * 100 + 250);

  const before = structuredClone(state.jobs);
  await approve(h);
  assert.deepEqual(pendingJobs(h.state()), [...REOPENED_TODAY, 'triage-drafter:cart.1', 'triage-drafter:cart.2', 'triage-drafter:cart.3'].sort());
  h.forget();
  assert.equal((await h.run({ concurrency: 6 })).status, 'awaiting_decision');
  assert.deepEqual(h.triageCalls().sort(), ['triage-drafter:cart.1', 'triage-drafter:cart.2', 'triage-drafter:cart.3']);
  state = h.state();
  for (const jobId of shards.filter((id) => !id.startsWith('cart.')).map((id) => `triage-drafter:${id}`)) assert.deepEqual(state.jobs[jobId].usage, before[jobId].usage, jobId);
  assert.equal(triageOf(h).findings.length, 249);
});
