// Ticket #222: approved specs go to the application repository through a pull
// request (docs/real-world-adoption.md sections 1, 2 and 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  planSpecPublication,
  publishApprovedSpecs,
  specPublicationsPath,
  SpecPublicationBlockedError,
  validateGitBranchName,
  validateSpecPrefix,
  type PullRequestConnector,
  type SpecPublicationEntry,
} from '../spec-publish.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { decideItem } from '../inbox.ts';
import { main, type CliDeps } from '../cli.ts';
import { hashSpecInputs, runPipeline, type EngineOptions } from '../orchestrator/engine.ts';
import { lintSpecFile } from '../broker/tools.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';
import type {
  AutomationSpecEntry,
  DecisionItem,
  DecisionKind,
  DecisionStatus,
  TestCase,
} from '../schemas.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------- helpers

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function writeText(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

type CleanupContext = { after(fn: () => void): void };

function makeRoot(t: CleanupContext, prefix = 'v2-spec-publish-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function decisionItem(
  id: string,
  kind: DecisionKind,
  payload: unknown,
  opts: { stage?: 'strategy' | 'findings'; status?: DecisionStatus; title?: string } = {},
): DecisionItem {
  const status = opts.status ?? 'pending';
  return {
    id,
    stage: opts.stage ?? (kind === 'strategy' ? 'strategy' : 'findings'),
    kind,
    title: opts.title ?? id,
    status,
    decided_by: status === 'pending' ? null : 'human:owner',
    decided_at: status === 'pending' ? null : '2026-12-16T00:00:00.000Z',
    rationale: null,
    payload,
  };
}

function strategyItem(status: DecisionStatus = 'approved'): DecisionItem {
  return decisionItem('dec-strategy', 'strategy', { groups: [], excluded: [] }, { status });
}

function writeDecisions(ctrl: string, items: DecisionItem[]): void {
  writeJson(path.join(ctrl, 'decisions.json'), { version: 2, items });
}

function makeWorkspace(root: string, opts: { decisions?: DecisionItem[] | null } = {}): { ws: string; ctrl: string } {
  const ws = path.join(root, 'ws');
  const ctrl = controlDirFor(ws);
  fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'e2e', 'api'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'work', 'cases'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'work', 'automation'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'app-facts'), { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  writeJson(path.join(ws, 'app-facts', 'testids.json'), { static: ['email-input'], dynamic: [] });
  writeJson(path.join(ws, 'e2e', 'e2e.config.json'), { allowedTags: ['regression', 'smoke', 'critical'] });
  if (opts.decisions === undefined) writeDecisions(ctrl, [strategyItem('approved')]);
  else if (opts.decisions !== null) writeDecisions(ctrl, opts.decisions);
  return { ws, ctrl };
}

function makeCase(
  id: string,
  opts: { area?: string; tickets?: string[]; flow?: string; type?: 'web' | 'api' | 'regression' | 'smoke'; source?: string } = {},
): TestCase {
  const area = opts.area ?? id.replace(/-\d{3}$/, '');
  const type = opts.type ?? 'regression';
  const source = opts.source ?? 'PRD §1.1';
  return {
    id,
    title: `${id} case`,
    type: type === 'web' ? 'regression' : type,
    suite: type === 'smoke' ? 'smoke' : 'regression',
    ...(opts.flow ? { flow: opts.flow } : {}),
    group: area,
    tickets: opts.tickets ?? ['TM-1'],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'The assertion fails on a wrong result.',
    steps: [{
      kind: 'check',
      action: 'open the screen',
      expected: 'the result is visible',
      sources: [source],
      items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'result visible', source }],
      ui_testids: ['email-input'],
    }],
  };
}

function writeCasesFile(ws: string, area: string, cases: TestCase[]): void {
  const source = cases[0]?.steps[0]?.sources?.[0] ?? 'PRD §1.1';
  writeJson(path.join(ws, 'work', 'cases', `${area}.json`), {
    area,
    rules: [{ rule_id: 'R1', source, condition: `${area} rule`, expected: 'works' }],
    cases,
    clarifications: [],
  });
}

function defaultSpec(caseId: string, opts: { tickets?: string[]; tags?: string[]; name?: string } = {}): string {
  const tickets = opts.tickets ?? ['TM-1'];
  return [
    `// case: ${caseId}`,
    `// tickets: [${tickets.join(', ')}]`,
    `// name: ${opts.name ?? `${caseId} spec`}`,
    `// tags: [${(opts.tags ?? ['regression']).join(', ')}]`,
    "import { test, expect } from '@playwright/test';",
    `test('${caseId}', async ({ page }) => {`,
    "  await page.goto('/signin');",
    `  await expect(page.getByTestId('email-input'), '${caseId}.1.a').toBeVisible();`,
    '});',
    '',
  ].join('\n');
}

function writeSpecFile(ws: string, specPath: string, content: string): void {
  writeText(path.join(ws, specPath), content);
}

function autoEntry(
  caseId: string,
  specPath: string | null,
  state: AutomationSpecEntry['state'] = 'verified',
): AutomationSpecEntry {
  return {
    case_id: caseId,
    spec_path: specPath,
    state,
    run_id: state === 'verified' || state === 'failed' ? 'run-1' : null,
    evidence: state === 'verified' ? 'passed live' : state === 'failed' ? 'failed live' : 'not in app',
    ...(state === 'not-in-app' || state === 'not-automated' ? { missing_need: 'not implemented yet' } : {}),
    checked_rules: ['R1'],
  };
}

function readState(ws: string): Record<string, any> {
  const statePath = path.join(controlDirFor(ws), 'state.json');
  return fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
    : { version: 2, stage: 'automation', pausedReason: null, jobs: {}, updatedAt: '2026-12-16T00:00:00.000Z' };
}

function writeState(ws: string, state: Record<string, unknown>): void {
  writeJson(path.join(controlDirFor(ws), 'state.json'), state);
}

/** What the orchestrator records when an automation job passes its gate. */
function recordAutomationJob(
  ws: string,
  fileName: string,
  kind: 'web' | 'api',
  area: string,
  status = 'done',
): void {
  const state = readState(ws);
  const relative = `work/automation/${fileName}`;
  const jobId = `${kind === 'api' ? 'automation-api' : 'automation-web'}:${area}`;
  state.jobs[jobId] = {
    jobId,
    role: kind === 'api' ? 'automation-api' : 'automation-web',
    area,
    status,
    attempts: 1,
    provider: 'fake',
    model: 'fake',
    outputPath: relative,
    usage: {},
    gateErrors: [],
    outputHash: sha256(fs.readFileSync(path.join(ws, relative))),
  };
  writeState(ws, state);
}

function writeAutomation(
  ws: string,
  fileName: string,
  kind: 'web' | 'api',
  area: string,
  specs: AutomationSpecEntry[],
  opts: { jobStatus?: string | null } = {},
): void {
  writeJson(path.join(ws, 'work', 'automation', fileName), { kind, area, specs });
  if (opts.jobStatus !== null) recordAutomationJob(ws, fileName, kind, area, opts.jobStatus ?? 'done');
}

function setupBasic(
  root: string,
  opts: { decisions?: DecisionItem[] | null; strategyStatus?: DecisionStatus } = {},
): { ws: string; ctrl: string; targetRepo: string; specPath: string } {
  const decisions = opts.decisions !== undefined
    ? opts.decisions
    : opts.strategyStatus !== undefined
      ? [strategyItem(opts.strategyStatus)]
      : undefined;
  const { ws, ctrl } = makeWorkspace(root, { decisions });
  writeCasesFile(ws, 'auth', [makeCase('auth-001', { area: 'auth', tickets: ['TM-1'], flow: 'sign-in' })]);
  const specPath = 'e2e/web/auth-001-auto.spec.ts';
  writeSpecFile(ws, specPath, defaultSpec('auth-001', { tickets: ['TM-1'] }));
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [autoEntry('auth-001', specPath)]);
  const targetRepo = path.join(root, 'target-app');
  fs.mkdirSync(targetRepo, { recursive: true });
  return { ws, ctrl, targetRepo, specPath };
}

function collectWorkArtifacts(ws: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.md'))) {
        hashes[path.relative(ws, abs).split(path.sep).join('/')] = sha256(fs.readFileSync(abs));
      }
    }
  };
  walk(path.join(ws, 'work'));
  return hashes;
}

function writeVerifyStamp(ws: string, ctrl: string): void {
  writeJson(path.join(ctrl, 'verify-stamp.json'), {
    version: 2,
    verifiedAt: '2026-12-16T00:00:00.000Z',
    trackerIntact: true,
    artifactHashes: collectWorkArtifacts(ws),
  });
}

function recordExecution(ws: string, caseOutcomes: Record<string, 'passed' | 'failed'> = {}): void {
  const state = readState(ws);
  state.executionSummary = {
    total: Object.keys(caseOutcomes).length,
    passed: Object.values(caseOutcomes).filter((value) => value === 'passed').length,
    failed: Object.values(caseOutcomes).filter((value) => value === 'failed').length,
    failingCases: Object.keys(caseOutcomes).filter((key) => caseOutcomes[key] === 'failed'),
    executionId: 'exec-1',
    specHash: hashSpecInputs(ws),
    flagsHash: 'flags',
    caseOutcomes,
    ranAt: '2026-12-16T00:00:00.000Z',
  };
  writeState(ws, state);
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function initGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'qa@example.test']);
  git(dir, ['config', 'user.name', 'QA Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeText(path.join(dir, 'README.md'), '# application\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'initial']);
  return git(dir, ['rev-parse', 'HEAD']);
}

async function captureMain(argv: string[], deps: CliDeps = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    const code = await main(argv, deps);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

// ---------------------------------------------------------------- validation

test('validateGitBranchName and validateSpecPrefix reject unsafe inputs', () => {
  assert.equal(validateGitBranchName('qa/auth-001'), 'qa/auth-001');
  assert.equal(validateGitBranchName('feat/publish_specs.v1'), 'feat/publish_specs.v1');
  assert.equal(validateGitBranchName('main', { allowDefaultBranch: true }), 'main');

  for (const bad of [
    '', ' x', 'x y', 'a\tb', 'a\nb', 'a\u0000b', 'a\u200bb', 'a\u202eb', 'a\u00a0b',
    '-branch', '/branch', 'branch/', '.branch', 'branch.', 'a..b', 'a@{b', 'a.lock', 'a.lock/b',
    'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a//b', 'a/../b', 'a/./b', '@',
    'x'.repeat(201),
  ]) {
    assert.throws(() => validateGitBranchName(bad), /branch/, JSON.stringify(bad));
  }
  for (const defaultBranch of ['main', 'master', 'HEAD', 'Main']) {
    assert.throws(() => validateGitBranchName(defaultBranch), /default branch/, defaultBranch);
  }
  assert.equal(validateGitBranchName('main', { allowDefaultBranch: true, label: 'baseBranch' }), 'main');

  assert.equal(validateSpecPrefix(undefined), '');
  assert.equal(validateSpecPrefix('tests/qa'), 'tests/qa');
  for (const bad of ['', '/abs', 'a/../../b', '../x', 'a/./b', '.git', 'x/.git/y', 'a//b', 'a\\b', 'a\0b', 'a\nb', ' tests/qa', 'tests/qa ', 'tests/qa/', 'C:/x']) {
    assert.throws(() => validateSpecPrefix(bad), /specPrefix/, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- eligibility gates

test('strategy must be approved or edited; pending, rejected and missing decisions block with exit code 2', async (t) => {
  for (const status of ['pending', 'rejected'] as const) {
    const root = makeRoot(t);
    const { ws, targetRepo } = setupBasic(root, { strategyStatus: status });
    assert.throws(
      () => planSpecPublication(ws, { targetRepo, branch: 'qa/publish', dryRun: true }),
      (error: unknown) => error instanceof SpecPublicationBlockedError && error.blockingIds.includes('dec-strategy'),
    );
    const cli = await captureMain(['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run']);
    assert.equal(cli.code, 2, status);
    assert.match(cli.stderr, /strategy is not approved/);
  }

  const root = makeRoot(t);
  const { ws, ctrl, targetRepo } = setupBasic(root);
  fs.rmSync(path.join(ctrl, 'decisions.json'));
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true }),
    (error: unknown) => error instanceof SpecPublicationBlockedError && error.blockingIds.includes('dec-strategy'),
  );
  assert.equal(fs.existsSync(path.join(ctrl, 'decisions.json')), false, 'planning must not create decisions.json');

  writeDecisions(ctrl, [{
    ...strategyItem('edited'),
    payload: {
      groups: [{
        id: 'auth',
        area: 'auth',
        title: 'Auth',
        inputs: ['PRD §1.1'],
        test_types: ['regression'],
        why: 'owner edited strategy',
      }],
      excluded: [],
    },
  }]);
  const plan = planSpecPublication(ws, { targetRepo, dryRun: true });
  assert.equal(plan.specs.length, 1);
  assert.equal(plan.strategyDecisionId, 'dec-strategy');
});

test('pending audit-flag targets spec, case, item, area or a global ref and blocks the selected specs', async (t) => {
  const targets = [
    'spec:e2e/web/auth-001-auto.spec.ts:1',
    'case:auth-001',
    'item:auth-001.1.a',
    'area:auth',
    'unparseable-global-ref',
    'finding:some-finding',
  ];
  for (const [index, targetRef] of targets.entries()) {
    const root = makeRoot(t);
    const { ws, targetRepo } = setupBasic(root, {
      decisions: [strategyItem('approved'), decisionItem(`dec-audit-${index}`, 'audit-flag', { target_ref: targetRef })],
    });
    assert.throws(
      () => planSpecPublication(ws, { targetRepo, branch: 'qa/publish', dryRun: true }),
      (error: unknown) =>
        error instanceof SpecPublicationBlockedError &&
        error.blockingIds.includes(`dec-audit-${index}`) &&
        /auth-001-auto\.spec\.ts/.test(error.message),
      targetRef,
    );
    const cli = await captureMain(['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run']);
    assert.equal(cli.code, 2, targetRef);
  }

  // A spec target that is a helper or the protected harness can taint every
  // spec importing it; a pending finding-stage item naming the case blocks too.
  const extraBlockers: Array<[DecisionKind, unknown]> = [
    ['audit-flag', { target_ref: 'spec:e2e/web/helpers.ts:3' }],
    ['audit-flag', { target_ref: 'spec:e2e/web/support.ts:1' }],
    ['audit-flag', { target_ref: 'draft:some-draft' }],
    ['audit-flag', {}],
    ['testid-request', { test_id: 'pay-button', screen: 'checkout', route: '/checkout', blocks_cases: ['auth-001'], verdict: 'testid-request', page_text_evidence: 'x', reason: 'x' }],
    ['clarification', { id: 'd1', kind: 'clarification', title: 'x', failing_cases: ['auth-001'], violated_sources: [], expected_behavior: 'x', observed_symptom: 'x', evidence_refs: [], body: 'x' }],
    ['bug', { id: 'd2', kind: 'bug', title: 'x', failing_cases: ['auth-001'], violated_sources: [], expected_behavior: 'x', observed_symptom: 'x', evidence_refs: [], body: 'x' }],
  ];
  for (const [index, [kind, payload]] of extraBlockers.entries()) {
    const root = makeRoot(t);
    const { ws, targetRepo } = setupBasic(root, {
      decisions: [strategyItem('approved'), decisionItem(`dec-extra-${index}`, kind, payload)],
    });
    assert.throws(
      () => planSpecPublication(ws, { targetRepo, dryRun: true }),
      (error: unknown) => error instanceof SpecPublicationBlockedError && error.blockingIds.includes(`dec-extra-${index}`),
      `${kind} ${JSON.stringify(payload)}`,
    );
  }

  // A non-blocking target or a decided audit-flag does not block.
  const root = makeRoot(t);
  const { ws, targetRepo } = setupBasic(root, {
    decisions: [
      strategyItem('approved'),
      decisionItem('dec-audit-other', 'audit-flag', { target_ref: 'area:cart' }),
      decisionItem('dec-audit-other-spec', 'audit-flag', { target_ref: 'spec:e2e/web/cart-001-auto.spec.ts:4' }),
      decisionItem('dec-audit-done', 'audit-flag', { target_ref: 'case:auth-001' }, { status: 'approved' }),
      decisionItem('dec-bug-other', 'bug', { id: 'd3', kind: 'bug', failing_cases: ['cart-001'] }),
      decisionItem('dec-env-note', 'env-note', { id: 'd4', kind: 'env-note', failing_cases: [] }),
    ],
  });
  const plan = planSpecPublication(ws, { targetRepo, dryRun: true });
  assert.equal(plan.specs.length, 1);
});

test('pending repair-proposal blocks its case until approved, and lint or unverified specs are handled fail-closed', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo } = setupBasic(root, {
    decisions: [
      strategyItem('approved'),
      decisionItem('dec-repair-auth', 'repair-proposal', { case_id: 'auth-001', spec_file: 'e2e/web/auth-001-auto.spec.ts' }),
    ],
  });
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, branch: 'qa/publish', dryRun: true }),
    (error: unknown) => error instanceof SpecPublicationBlockedError && error.blockingIds.includes('dec-repair-auth'),
  );
  const cli = await captureMain(['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run']);
  assert.equal(cli.code, 2);

  // Once the owner approves the repair proposal, publication is allowed.
  writeDecisions(ctrl, [
    strategyItem('approved'),
    decisionItem('dec-repair-auth', 'repair-proposal', { case_id: 'auth-001' }, { status: 'approved' }),
  ]);
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true }).specs.length, 1);

  // Unverified automation entries are excluded without touching their spec path.
  writeAutomation(ws, 'web-cart.json', 'web', 'cart', [
    autoEntry('cart-001', 'e2e/web/cart-001-auto.spec.ts', 'failed'),
    autoEntry('cart-002', 'e2e/web/cart-002-auto.spec.ts', 'not-in-app'),
  ]);
  const onlyVerified = planSpecPublication(ws, { targetRepo, dryRun: true });
  assert.deepEqual(onlyVerified.specs.map((spec) => spec.sourcePath), ['e2e/web/auth-001-auto.spec.ts']);

  // A tampered spec that fails lint is refused with exit code 3, never published.
  writeSpecFile(ws, 'e2e/web/auth-001-auto.spec.ts', `${defaultSpec('auth-001')}const bad = () => page.waitForTimeout(10);\n`);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /failed lint/);
  const lintCli = await captureMain(['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run']);
  assert.equal(lintCli.code, 3);
  assert.match(lintCli.stderr, /failed lint/);
});

test('requireVerified demands a valid regular verify-stamp.json matching the current work artifacts', (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo } = setupBasic(root);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, branch: 'qa/publish', dryRun: true, requireVerified: true }),
    /verify stamp is missing/,
  );
  writeJson(path.join(ctrl, 'verify-stamp.json'), { version: 2, verifiedAt: 'now', trackerIntact: true, artifactHashes: {} });
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }),
    /does not cover work\/cases\/auth\.json/,
  );
  writeVerifyStamp(ws, ctrl);
  // The stamp hashes work/ only: without a recorded execution spec hash the
  // specs themselves are unverified.
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }),
    /needs a recorded execution/,
  );
  recordExecution(ws, { 'auth-001': 'passed' });
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }).specs.length, 1);

  // A spec edited after the latest execution makes the stamp stale, even
  // though work/ is unchanged.
  const specAbs = path.join(ws, 'e2e/web/auth-001-auto.spec.ts');
  const specOriginal = fs.readFileSync(specAbs, 'utf8');
  fs.writeFileSync(specAbs, `${specOriginal}// edited after execution\n`);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }),
    /specs under e2e\/web changed after the latest execution/,
  );
  fs.writeFileSync(specAbs, specOriginal);
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }).specs.length, 1);

  // Changing a work artifact makes the stamp stale.
  writeCasesFile(ws, 'auth', [makeCase('auth-001', { area: 'auth', tickets: ['TM-1'], flow: 'sign-in' })]);
  writeText(path.join(ws, 'work', 'cases', 'auth.json'), `${fs.readFileSync(path.join(ws, 'work', 'cases', 'auth.json'), 'utf8')}\n`);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }),
    /verify stamp is stale/,
  );
});

test('symlinked workspace, control, spec, target directory, target file or prefix are refused', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo, specPath } = setupBasic(root);
  const outside = path.join(root, 'outside.txt');
  writeText(outside, defaultSpec('auth-001', { tickets: ['TM-1'] }));

  const wsLink = path.join(root, 'ws-link');
  fs.symlinkSync(ws, wsLink);
  assert.throws(() => planSpecPublication(wsLink, { targetRepo, dryRun: true }), /symlink/);
  const wsLinkCli = await captureMain(['publish-specs', '--workspace', wsLink, '--target-repo', targetRepo, '--dry-run']);
  assert.equal(wsLinkCli.code, 3);

  const targetLink = path.join(root, 'target-link');
  fs.symlinkSync(targetRepo, targetLink);
  assert.throws(() => planSpecPublication(ws, { targetRepo: targetLink, dryRun: true }), /symlink/);

  // Symlinked spec file.
  const specAbs = path.join(ws, specPath);
  fs.rmSync(specAbs);
  fs.symlinkSync(outside, specAbs);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /symlink|regular file/);
  fs.rmSync(specAbs);
  writeText(specAbs, defaultSpec('auth-001', { tickets: ['TM-1'] }));

  // Symlinked target file.
  const targetFile = path.join(targetRepo, specPath);
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.symlinkSync(outside, targetFile);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /symlink/);
  fs.unlinkSync(targetFile);

  // Symlinked prefix directory under target repo.
  const prefixLink = path.join(targetRepo, 'tests');
  fs.symlinkSync(root, prefixLink);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, specPrefix: 'tests/qa', dryRun: true }),
    /symlink/,
  );
  fs.unlinkSync(prefixLink);

  // Overlapping target and workspace/control directories are refused.
  assert.throws(() => planSpecPublication(ws, { targetRepo: path.join(ws, 'inside'), dryRun: true }), /does not exist/);
  fs.mkdirSync(path.join(ws, 'inside'));
  assert.throws(() => planSpecPublication(ws, { targetRepo: path.join(ws, 'inside'), dryRun: true }), /overlap/);
  fs.rmdirSync(path.join(ws, 'inside'));
  assert.throws(
    () => planSpecPublication(ws, { targetRepo: controlDirFor(ws), dryRun: true }),
    /overlap/,
  );

  // Symlinked control directory is refused too.
  const ctrlReal = `${ctrl}-real`;
  fs.renameSync(ctrl, ctrlReal);
  fs.symlinkSync(ctrlReal, ctrl);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /symlink/);
});

test('api-kind specs publish from e2e/web like the pipeline writes them; e2e/api, nested and .js paths are refused', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl } = makeWorkspace(root);
  writeCasesFile(ws, 'auth', [makeCase('authapi-001', { area: 'auth', tickets: ['TM-9'], type: 'api' })]);
  // Both automation roles write e2e/web (v2/roles.yaml); the automation gate
  // accepts only e2e/web/<kebab>.spec.ts.
  const specPath = 'e2e/web/authapi-001-auto.spec.ts';
  writeSpecFile(ws, specPath, defaultSpec('authapi-001', { tickets: ['TM-9'] }));
  writeAutomation(ws, 'api-auth.json', 'api', 'auth', [autoEntry('authapi-001', specPath)]);
  const targetRepo = path.join(root, 'api-target');
  fs.mkdirSync(targetRepo, { recursive: true });
  const result = await publishApprovedSpecs(ws, { targetRepo, noGit: true, specPrefix: 'tests/qa' });
  assert.deepEqual(result.plan.specs.map((spec) => spec.sourcePath), [specPath]);
  assert.equal(fs.existsSync(path.join(targetRepo, 'tests/qa', specPath)), true);
  assert.equal(fs.existsSync(path.join(ctrl, 'spec-publications.json')), true);

  for (const badPath of [
    'e2e/api/authapi-001-auto.spec.ts',
    'e2e/web/nested/authapi-001-auto.spec.ts',
    'e2e/web/authapi-001-auto.spec.js',
    'e2e/web/support.ts',
    'e2e/web/playwright.config.ts',
  ]) {
    writeSpecFile(ws, badPath, defaultSpec('authapi-001', { tickets: ['TM-9'] }));
    writeAutomation(ws, 'api-auth.json', 'api', 'auth', [autoEntry('authapi-001', badPath)]);
    assert.throws(
      () => planSpecPublication(ws, { targetRepo, noGit: true, dryRun: true }),
      /invalid or protected spec_path/,
      badPath,
    );
  }
  // The shared broker lint keeps its e2e/web-only scope.
  const apiLint = lintSpecFile(ws, 'e2e/api/authapi-001-auto.spec.ts', [], null);
  assert.equal(apiLint.ok, false);
  assert.match(apiLint.problems[0].message, /inside e2e\/web/);
});

test('only automation output the orchestrator accepted is publishable (job done, output hash, file name)', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo, specPath } = setupBasic(root);
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true }).specs.length, 1);

  for (const status of ['failed', 'running', 'pending', 'paused_budget', 'pending_external']) {
    recordAutomationJob(ws, 'web-auth.json', 'web', 'auth', status);
    assert.throws(
      () => planSpecPublication(ws, { targetRepo, dryRun: true }),
      new RegExp(`job automation-web:auth is ${status}, not done`),
      status,
    );
    const cli = await captureMain(['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run']);
    assert.equal(cli.code, 3, status);
  }
  recordAutomationJob(ws, 'web-auth.json', 'web', 'auth');

  // The agent-written output edited after the job completed (for example a
  // failed entry turned into verified) is refused.
  const automationFile = path.join(ws, 'work', 'automation', 'web-auth.json');
  const original = fs.readFileSync(automationFile, 'utf8');
  fs.writeFileSync(automationFile, `${original}\n`);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /changed after job automation-web:auth completed/);
  fs.writeFileSync(automationFile, original);

  // A job record for another output path, a missing job and missing state.
  const state = readState(ws);
  state.jobs['automation-web:auth'].outputPath = 'work/automation/web-other.json';
  writeState(ws, state);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /records a different output path/);
  delete state.jobs['automation-web:auth'];
  writeState(ws, state);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /missing from state\.json/);
  fs.rmSync(path.join(ctrl, 'state.json'));
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /has no run state/);

  // A copied output under another file name is refused even with a job record.
  fs.renameSync(automationFile, path.join(ws, 'work', 'automation', 'web-auth-copy.json'));
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /expected file web-auth\.json/);
  fs.renameSync(path.join(ws, 'work', 'automation', 'web-auth-copy.json'), automationFile);
  recordAutomationJob(ws, 'web-auth.json', 'web', 'auth');
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true }).specs[0].sourcePath, specPath);
});

test('a verified entry must bind to a known ready case of its area, agree with every other entry and not have failed its latest execution', (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo, specPath } = setupBasic(root);

  // Unknown case: the lint item mapping would be skipped, so it is refused.
  writeSpecFile(ws, 'e2e/web/ghost-001-auto.spec.ts', defaultSpec('ghost-001'));
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [
    autoEntry('auth-001', specPath),
    autoEntry('ghost-001', 'e2e/web/ghost-001-auto.spec.ts'),
  ]);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /ghost-001: case is not defined in work\/cases/);

  // A verified entry pointing at another case's spec.
  writeCasesFile(ws, 'auth', [
    makeCase('auth-001', { area: 'auth', tickets: ['TM-1'], flow: 'sign-in' }),
    makeCase('auth-002', { area: 'auth', tickets: ['TM-1'] }),
  ]);
  writeSpecFile(ws, 'e2e/web/auth-002-auto.spec.ts', defaultSpec('auth-001'));
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [
    autoEntry('auth-001', specPath),
    autoEntry('auth-002', 'e2e/web/auth-002-auto.spec.ts'),
  ]);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /auth-002: spec failed lint: .*area-scope/);

  // The same spec path claimed by a verified and a failed entry, or one case twice.
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [
    autoEntry('auth-001', specPath),
    autoEntry('auth-002', specPath, 'failed'),
  ]);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /conflicting automation entries/);
  // The schema refuses one case twice in a file; across files it is a conflict.
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [autoEntry('auth-001', specPath)]);
  writeAutomation(ws, 'api-auth.json', 'api', 'auth', [autoEntry('auth-001', specPath, 'failed')]);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /conflicting automation entries/);
  fs.rmSync(path.join(ws, 'work', 'automation', 'api-auth.json'));
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [
    autoEntry('auth-001', specPath),
    autoEntry('auth-002', `./${specPath}`, 'not-in-app'),
  ]);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /conflicting automation entries/);

  // A blocked case, or a case from another area's cases file.
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [autoEntry('auth-001', specPath)]);
  const blocked = { ...makeCase('auth-001', { area: 'auth', tickets: ['TM-1'] }), status: 'blocked' as const, blocked_reason: 'waiting for a test id' };
  writeCasesFile(ws, 'auth', [blocked]);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /case status is blocked, not ready/);
  fs.rmSync(path.join(ws, 'work', 'cases', 'auth.json'));
  writeCasesFile(ws, 'cart', [makeCase('auth-001', { area: 'cart', tickets: ['TM-1'] })]);
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /case belongs to area cart, not auth/);
  fs.rmSync(path.join(ws, 'work', 'cases', 'cart.json'));
  writeCasesFile(ws, 'auth', [makeCase('auth-001', { area: 'auth', tickets: ['TM-1'], flow: 'sign-in' })]);

  // Verified at authoring time but failing in the latest execution.
  recordExecution(ws, { 'auth-001': 'failed' });
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /spec failed its latest execution \(exec-1\)/);
  recordExecution(ws, { 'auth-001': 'passed' });
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true }).specs.length, 1);
});

test('corrupt or symlinked work JSON and a corrupt ledger fail closed with exit code 3', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo } = setupBasic(root);
  const automationFile = path.join(ws, 'work', 'automation', 'web-auth.json');
  const original = fs.readFileSync(automationFile, 'utf8');
  fs.writeFileSync(automationFile, '{ not json');
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /not valid JSON/);
  fs.writeFileSync(automationFile, original);

  const casesFile = path.join(ws, 'work', 'cases', 'auth.json');
  const casesOriginal = fs.readFileSync(casesFile, 'utf8');
  fs.rmSync(casesFile);
  fs.symlinkSync(path.join(root, 'decoy.json'), casesFile);
  writeJson(path.join(root, 'decoy.json'), JSON.parse(casesOriginal));
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /symlink|regular non-symlink/);
  fs.rmSync(casesFile);
  fs.writeFileSync(casesFile, casesOriginal);

  writeText(path.join(ctrl, 'spec-publications.json'), 'not json');
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, noGit: true }),
    /ledger is not valid JSON|ledger is corrupt/,
  );
  fs.rmSync(path.join(ctrl, 'spec-publications.json'));
  fs.symlinkSync(path.join(root, 'outside-ledger.json'), path.join(ctrl, 'spec-publications.json'));
  writeText(path.join(root, 'outside-ledger.json'), '{}');
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, noGit: true }),
    /ledger is fail-closed|symlink/,
  );
});

// ---------------------------------------------------------------- dry-run and proposal

test('dry-run computes add/update/unchanged plan and PR proposal without touching the target repo or ledger', (t) => {
  const root = makeRoot(t);
  const { ws, ctrl } = makeWorkspace(root);
  const targetRepo = path.join(root, 'target-app');
  fs.mkdirSync(targetRepo, { recursive: true });

  const auth = makeCase('auth-001', { area: 'auth', tickets: ['TM-1'], flow: 'sign-in', source: 'PRD §1.1 | <unsafe>' });
  const cart = makeCase('cart-001', { area: 'cart', tickets: ['TM-2'], flow: 'cart' });
  const order = makeCase('order-001', { area: 'order', tickets: ['TM-3'], flow: 'orders' });
  writeCasesFile(ws, 'auth', [auth]);
  writeCasesFile(ws, 'cart', [cart]);
  writeCasesFile(ws, 'order', [order]);

  const authSpec = 'e2e/web/auth-001-auto.spec.ts';
  const cartSpec = 'e2e/web/cart-001-auto.spec.ts';
  const orderSpec = 'e2e/web/order-001-auto.spec.ts';
  writeSpecFile(ws, authSpec, defaultSpec('auth-001', { tickets: ['TM-1'] }));
  writeSpecFile(ws, cartSpec, defaultSpec('cart-001', { tickets: ['TM-2'] }));
  writeSpecFile(ws, orderSpec, defaultSpec('order-001', { tickets: ['TM-3'] }));
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [autoEntry('auth-001', authSpec)]);
  writeAutomation(ws, 'web-cart.json', 'web', 'cart', [autoEntry('cart-001', cartSpec)]);
  writeAutomation(ws, 'web-order.json', 'web', 'order', [autoEntry('order-001', orderSpec)]);

  // cart exists with older content (update); order already matches (unchanged).
  const oldCart = defaultSpec('cart-001', { tickets: ['TM-2'], name: 'old version' });
  writeText(path.join(targetRepo, cartSpec), oldCart);
  writeText(path.join(targetRepo, orderSpec), fs.readFileSync(path.join(ws, orderSpec), 'utf8'));

  const targetSnapshot = {
    cart: fs.readFileSync(path.join(targetRepo, cartSpec), 'utf8'),
    order: fs.readFileSync(path.join(targetRepo, orderSpec), 'utf8'),
    files: fs.readdirSync(targetRepo, { recursive: true }).sort(),
  };

  const outDir = path.join(root, 'dry-run-out');
  const result = publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/specs',
    dryRun: true,
    outDir,
  });
  return result.then((resolved) => {
    assert.equal(resolved.applied, false);
    assert.equal(resolved.dryRun, true);
    assert.equal(resolved.commitSha, null);
    assert.equal(resolved.prResult, null);
    assert.deepEqual(
      resolved.plan.specs.map((spec) => [spec.sourcePath, spec.action]),
      [
        [authSpec, 'add'],
        [cartSpec, 'update'],
        [orderSpec, 'unchanged'],
      ],
    );
    assert.equal(resolved.plan.specs[0].sha256, sha256(fs.readFileSync(path.join(ws, authSpec))));
    assert.equal(resolved.plan.specs[0].targetSha256, null);
    assert.equal(resolved.plan.specs[1].targetSha256, sha256(oldCart));
    assert.equal(resolved.plan.specs[2].targetSha256, resolved.plan.specs[2].sha256);
    assert.deepEqual(resolved.proposal.summary.added, 1);
    assert.deepEqual(resolved.proposal.summary.updated, 1);
    assert.deepEqual(resolved.proposal.summary.unchanged, 1);
    assert.deepEqual(resolved.proposal.summary.areas, ['auth', 'cart', 'order']);
    assert.deepEqual(resolved.proposal.summary.cases, ['auth-001', 'cart-001', 'order-001']);
    assert.deepEqual(resolved.proposal.summary.tickets, ['TM-1', 'TM-2', 'TM-3']);
    assert.match(resolved.proposal.title, /^qa: publish 3 approved specs \(TM-1, TM-2, TM-3\)$/);
    assert.match(resolved.proposal.contentHash, /^[0-9a-f]{64}$/);
    assert.match(resolved.proposal.markdown, /generated and verified by the QA pipeline/);
    assert.match(resolved.proposal.markdown, /human code review before merge/);
    assert.match(resolved.proposal.markdown, /PRD §1\.1 \\\| &lt;unsafe&gt;/);
    assert.equal(resolved.proposal.markdown.includes('<unsafe>'), false);
    assert.match(resolved.proposal.markdown, /sign-in/);
    assert.match(resolved.proposal.markdown, /`TM-1`/);
    assert.ok(resolved.proposal.markdown.includes(resolved.plan.specs[0].sha256));

    // Proposal files written only in the explicit outDir; target and ledger untouched.
    assert.deepEqual(resolved.writtenFiles, [
      path.join(outDir, 'pr-proposal.json'),
      path.join(outDir, 'pr-proposal.md'),
    ]);
    const proposalJson = JSON.parse(fs.readFileSync(path.join(outDir, 'pr-proposal.json'), 'utf8'));
    assert.equal(proposalJson.contentHash, resolved.proposal.contentHash);
    assert.equal(fs.readFileSync(path.join(outDir, 'pr-proposal.md'), 'utf8'), resolved.proposal.markdown);
    assert.deepEqual(
      {
        cart: fs.readFileSync(path.join(targetRepo, cartSpec), 'utf8'),
        order: fs.readFileSync(path.join(targetRepo, orderSpec), 'utf8'),
        files: fs.readdirSync(targetRepo, { recursive: true }).sort(),
      },
      targetSnapshot,
    );
    assert.equal(fs.existsSync(specPublicationsPath(ws)), false);
    assert.equal(fs.existsSync(path.join(ctrl, 'spec-publications')), false);

    // Dry-run without an explicit outDir writes nothing; repeated planning is deterministic.
    const noOut = publishApprovedSpecs(ws, { targetRepo, branch: 'qa/specs', dryRun: true });
    return noOut.then((second) => {
      assert.deepEqual(second.writtenFiles, []);
      assert.equal(second.proposal.contentHash, resolved.proposal.contentHash);
    });
  });
});

test('dry-run with no explicit outDir and planSpecPublication are pure reads', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo } = setupBasic(root);
  const before = fs.readdirSync(ctrl).sort();
  const plan = planSpecPublication(ws, { targetRepo, dryRun: true });
  assert.equal(plan.specs[0].action, 'add');
  assert.equal(plan.proposal.branch, null);
  const result = await publishApprovedSpecs(ws, { targetRepo, dryRun: true });
  assert.equal(result.writtenFiles.length, 0);
  assert.equal(fs.existsSync(specPublicationsPath(ws)), false);
  assert.equal(fs.readdirSync(targetRepo).length, 0);
  assert.deepEqual(fs.readdirSync(ctrl).sort(), before);
});

// ---------------------------------------------------------------- git target

test('git apply creates a branch, copies only approved specs, commits locally and records proposal + ledger', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo, specPath } = setupBasic(root);
  // A failed automation entry must not be published.
  writeAutomation(ws, 'web-cart.json', 'web', 'cart', [
    autoEntry('cart-001', 'e2e/web/cart-001-auto.spec.ts', 'failed'),
  ]);
  const initialHead = initGitRepo(targetRepo);

  const result = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/auth-001',
    commit: true,
  });
  assert.equal(result.applied, true);
  assert.equal(result.dryRun, false);
  assert.match(result.commitSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(targetRepo, ['rev-parse', 'HEAD']), result.commitSha);
  assert.notEqual(result.commitSha, initialHead);
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'qa/auth-001');
  assert.equal(git(targetRepo, ['log', '-1', '--pretty=%s']), result.proposal.title);
  assert.equal(git(targetRepo, ['status', '--porcelain']), '');
  assert.equal(git(targetRepo, ['show', '--name-only', '--pretty=format:', 'HEAD']).trim(), specPath);

  const targetBytes = fs.readFileSync(path.join(targetRepo, specPath));
  assert.equal(sha256(targetBytes), result.plan.specs[0].sha256);
  assert.deepEqual(targetBytes, fs.readFileSync(path.join(ws, specPath)));
  assert.equal(fs.existsSync(path.join(targetRepo, 'e2e/web/cart-001-auto.spec.ts')), false);

  const outDir = path.join(ctrl, 'spec-publications', 'qa-auth-001');
  assert.equal(result.outDir, outDir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'pr-proposal.json'), 'utf8')).contentHash, result.proposal.contentHash);
  assert.equal(fs.readFileSync(path.join(outDir, 'pr-proposal.md'), 'utf8'), result.proposal.markdown);

  const ledger = JSON.parse(fs.readFileSync(specPublicationsPath(ws), 'utf8'));
  assert.equal(ledger.version, 1);
  assert.equal(ledger.publications.length, 1);
  const record = ledger.publications[0];
  assert.equal(record.commitSha, result.commitSha);
  assert.equal(record.branch, 'qa/auth-001');
  assert.equal(record.targetRepo, path.resolve(targetRepo));
  assert.equal(record.contentHash, result.proposal.contentHash);
  assert.equal(record.specCount, 1);
  assert.equal(record.added, 1);
  assert.equal(record.updated, 0);
  assert.equal(record.unchanged, 0);
  assert.deepEqual(record.files, [{
    sourcePath: specPath,
    targetPath: specPath,
    action: 'add',
    sha256: result.plan.specs[0].sha256,
    targetSha256: null,
  }]);
});

test('git apply refuses a dirty repo unless allowDirty, and commits only explicit spec paths', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo, specPath } = setupBasic(root);
  initGitRepo(targetRepo);
  fs.writeFileSync(path.join(targetRepo, 'README.md'), '# modified\n');

  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/dirty', commit: true }),
    /uncommitted changes/,
  );
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');

  const result = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/dirty',
    commit: true,
    allowDirty: true,
  });
  assert.match(result.commitSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(targetRepo, ['show', '--name-only', '--pretty=format:', 'HEAD']).trim(), specPath);
  const status = git(targetRepo, ['status', '--porcelain']);
  assert.match(status, /README\.md/);
  assert.doesNotMatch(status, /auth-001-auto\.spec\.ts/);
});

test('git apply refuses default branches and existing branches unless explicitly allowed; unchanged reruns skip empty commits', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo, specPath } = setupBasic(root);
  initGitRepo(targetRepo);

  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'main', commit: true }),
    /default branch/,
  );
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'master', commit: true }),
    /default branch/,
  );

  const first = await publishApprovedSpecs(ws, { targetRepo, branch: 'qa/reuse', commit: true });
  assert.match(first.commitSha ?? '', /^[0-9a-f]{40}$/);
  const headAfterFirst = git(targetRepo, ['rev-parse', 'HEAD']);

  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/reuse', commit: true }),
    /branch already exists/,
  );

  const second = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/reuse',
    commit: true,
    allowExistingBranch: true,
  });
  assert.deepEqual(second.plan.specs.map((spec) => spec.action), ['unchanged']);
  assert.equal(second.commitSha, null);
  assert.equal(git(targetRepo, ['rev-parse', 'HEAD']), headAfterFirst);
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'qa/reuse');
  assert.equal(fs.readFileSync(path.join(targetRepo, specPath), 'utf8'), defaultSpec('auth-001', { tickets: ['TM-1'] }));
  const ledger = JSON.parse(fs.readFileSync(specPublicationsPath(ws), 'utf8'));
  assert.equal(ledger.publications.length, 2);
  assert.equal(ledger.publications[1].unchanged, 1);
  assert.equal(ledger.publications[1].commitSha, null);

  // allowDefaultBranch on an already checked-out default branch also needs allowExistingBranch.
  const allowed = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'main',
    allowDefaultBranch: true,
    allowExistingBranch: true,
    commit: false,
  });
  assert.equal(allowed.plan.branch, 'main');
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
});

test('git apply can create a branch from baseBranch', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo } = setupBasic(root);
  initGitRepo(targetRepo);
  git(targetRepo, ['checkout', '-q', '-b', 'release']);
  writeText(path.join(targetRepo, 'RELEASE.md'), 'release\n');
  git(targetRepo, ['add', 'RELEASE.md']);
  git(targetRepo, ['commit', '-q', '-m', 'release marker']);
  const releaseSha = git(targetRepo, ['rev-parse', 'HEAD']);
  git(targetRepo, ['checkout', '-q', 'main']);

  const result = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/from-release',
    baseBranch: 'release',
    commit: true,
  });
  assert.match(result.commitSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(targetRepo, ['rev-parse', 'HEAD~1']), releaseSha);
  await assert.rejects(
    () => publishApprovedSpecs(ws, {
      targetRepo,
      branch: 'qa/from-missing',
      baseBranch: 'no-such-base',
      commit: true,
    }),
    /base branch does not resolve/,
  );
});

// ---------------------------------------------------------------- filters, prefix, noGit, connector

test('specPrefix, case and area filters, noGit directory targets and connector receipts work', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl } = makeWorkspace(root);
  writeCasesFile(ws, 'auth', [makeCase('auth-001', { area: 'auth', tickets: ['TM-1'] })]);
  writeCasesFile(ws, 'cart', [makeCase('cart-001', { area: 'cart', tickets: ['TM-2'] })]);
  const authSpec = 'e2e/web/auth-001-auto.spec.ts';
  const cartSpec = 'e2e/web/cart-001-auto.spec.ts';
  writeSpecFile(ws, authSpec, defaultSpec('auth-001', { tickets: ['TM-1'] }));
  writeSpecFile(ws, cartSpec, defaultSpec('cart-001', { tickets: ['TM-2'] }));
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [autoEntry('auth-001', authSpec)]);
  writeAutomation(ws, 'web-cart.json', 'web', 'cart', [autoEntry('cart-001', cartSpec)]);

  const targetRepo = path.join(root, 'plain-app');
  fs.mkdirSync(targetRepo, { recursive: true });

  const planned = planSpecPublication(ws, {
    targetRepo,
    noGit: true,
    specPrefix: 'tests/qa',
    cases: ['auth-001'],
  });
  assert.deepEqual(planned.specs.map((spec) => [spec.sourcePath, spec.targetPath]), [
    [authSpec, `tests/qa/${authSpec}`],
  ]);

  assert.throws(
    () => planSpecPublication(ws, { targetRepo, noGit: true, cases: ['auth-999'] }),
    /no eligible spec/,
  );
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, noGit: true, areas: ['checkout'] }),
    /no eligible spec/,
  );
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, noGit: true, commit: true }),
    /commit cannot be combined with noGit/,
  );

  const calls: unknown[] = [];
  const connector: PullRequestConnector = {
    async createPullRequest(proposal) {
      calls.push(proposal);
      return { provider: 'fixture', id: 'pr-1', url: 'https://example.test/pr/1' };
    },
  };
  const dryRun = await publishApprovedSpecs(ws, { targetRepo, noGit: true, dryRun: true, prConnector: connector });
  assert.equal(calls.length, 0, 'dry-run must not call the connector');

  const result = await publishApprovedSpecs(ws, {
    targetRepo,
    noGit: true,
    specPrefix: 'tests/qa',
    cases: ['auth-001'],
    prConnector: connector,
  });
  assert.equal(result.applied, true);
  assert.equal(result.commitSha, null);
  assert.equal(calls.length, 1);
  assert.equal((calls[0] as { contentHash: string }).contentHash, result.proposal.contentHash);
  assert.deepEqual(result.prResult, { provider: 'fixture', id: 'pr-1', url: 'https://example.test/pr/1' });
  assert.equal(fs.existsSync(path.join(targetRepo, `tests/qa/${authSpec}`)), true);
  assert.equal(fs.existsSync(path.join(targetRepo, `tests/qa/${cartSpec}`)), false);
  assert.equal(fs.existsSync(path.join(targetRepo, authSpec)), false);
  assert.equal(result.outDir, path.join(ctrl, 'spec-publications', 'run'));
  const ledger = JSON.parse(fs.readFileSync(specPublicationsPath(ws), 'utf8'));
  assert.deepEqual(ledger.publications[0].prReceipt, result.prResult);
  assert.equal(ledger.publications[0].commitSha, null);

  // Area filter selects the other spec.
  const areaTarget = path.join(root, 'area-app');
  fs.mkdirSync(areaTarget, { recursive: true });
  const areaResult = await publishApprovedSpecs(ws, { targetRepo: areaTarget, noGit: true, areas: ['cart'] });
  assert.deepEqual(areaResult.plan.specs.map((spec) => spec.sourcePath), [cartSpec]);
  assert.equal(fs.existsSync(path.join(areaTarget, cartSpec)), true);
  assert.equal(fs.existsSync(path.join(areaTarget, authSpec)), false);

  // A second publication appends to the ledger atomically.
  const ledgerAfter = JSON.parse(fs.readFileSync(specPublicationsPath(ws), 'utf8'));
  assert.equal(ledgerAfter.publications.length, 2);
});

test('git apply without commit writes files on the new branch but leaves no commit', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo, specPath } = setupBasic(root);
  const initial = initGitRepo(targetRepo);
  const result = await publishApprovedSpecs(ws, { targetRepo, branch: 'qa/no-commit' });
  assert.equal(result.commitSha, null);
  assert.equal(git(targetRepo, ['rev-parse', 'HEAD']), initial);
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'qa/no-commit');
  assert.equal(fs.existsSync(path.join(targetRepo, specPath)), true);
  assert.match(git(targetRepo, ['status', '--porcelain', '-uall']), /auth-001-auto\.spec\.ts/);
});

// ---------------------------------------------------------------- authoring pipeline end-to-end

function activeTicketKeys(ws: string): string[] {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  return tracker.tickets
    .filter((ticket) => ticket.status !== 'done' && ticket.type !== 'chore' && ticket.type !== 'task')
    .map((ticket) => ticket.key);
}

function authoringSpecFor(c: TestCase, kind: 'api' | 'web'): string {
  const items = c.steps.flatMap((step) => step.items ?? []);
  const assertions = items.map((item) => (kind === 'web'
    ? `  await expect(page.getByTestId('email-input'), '${item.id}').toBeVisible();`
    : `  expect(res.status, '${item.id}').toBe(200);`));
  return [
    `// case: ${c.id}`,
    '// tickets: [none]',
    `// name: ${c.id}-${kind}`,
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    `test('${c.id}', async () => {`,
    "  const page = { getByTestId: (_id: string) => ({}) };",
    '  const res = { status: 200 };',
    ...assertions,
    '});',
    '',
  ].join('\n');
}

test('authoring loop pipeline output publishes end-to-end into a temp git repo', async (t) => {
  const root = makeRoot(t);
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const active = activeTicketKeys(ws);
  const ticket = active[0];
  const excluded = active.slice(1).map((key) => ({ input: key, why: 'deferred in test' }));
  const cases: TestCase[] = [
    {
      id: 'signin-001',
      title: 'Sign in works',
      type: 'regression',
      suite: 'regression',
      group: 'sign-in',
      tickets: ticket ? [ticket] : [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'Sign-in can break.',
      steps: [{
        kind: 'check',
        action: 'open the sign-in screen',
        expected: 'the sign-in form is visible',
        sources: ['PRD §1.1'],
        items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'form visible', source: 'PRD §1.1' }],
        ui_testids: ['email-input'],
      }],
    },
    {
      id: 'authapi-001',
      title: 'Sign-in API works',
      type: 'api',
      suite: 'regression',
      group: 'sign-in',
      tickets: ticket ? [ticket] : [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'The API can fail.',
      steps: [{
        kind: 'check',
        action: 'call the sign-in API',
        expected: 'the session is created',
        sources: ['PRD §1.1'],
        items: [{ id: 'authapi-001.1.a', kind: 'expectation', text: '200 response', source: 'PRD §1.1' }],
      }],
    },
  ];

  const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
    const base = {
      usage: { ...EMPTY_USAGE('fake'), costUsd: 0, turns: 1 },
      toolTrace: [],
      denials: [],
      provider: req.provider,
      model: req.model,
    };
    const ok = (parsed: unknown): AdapterResult => {
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return { status: 'ok', parsed, ...base } as AdapterResult;
    };
    if (req.role.id === 'watcher') {
      const watchFile = path.join(ws, req.contextFiles[0]);
      const wd = fs.existsSync(watchFile)
        ? JSON.parse(fs.readFileSync(watchFile, 'utf8')) as {
            tickets?: Array<{ key: string }>;
            changedTickets?: Array<{ key: string }>;
          }
        : {};
      const items = new Map<string, { key: string }>();
      for (const entry of [...(wd.tickets ?? []), ...(wd.changedTickets ?? [])]) items.set(entry.key, entry);
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-16',
        tickets: [...items.values()].map((entry) => ({ key: entry.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
        chat: [],
        quoted_instructions: [],
      });
    }
    if (req.role.id === 'strategist') {
      return ok({
        groups: [{
          id: 'sign-in',
          area: 'auth',
          title: 'Sign in',
          inputs: ['PRD §1.1', ...(ticket ? [ticket] : [])],
          test_types: ['regression'],
          why: 'Core entry path',
        }],
        excluded,
      });
    }
    if (req.role.id === 'analyst') {
      return ok({
        area: 'auth',
        rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid sign-in', expected: 'signed in' }],
        cases,
        clarifications: [],
      });
    }
    if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
      const kind = req.role.id === 'automation-api' ? 'api' : 'web';
      const areaCases = cases.filter((c) => (kind === 'api' ? c.type === 'api' : c.type !== 'api'));
      const specs = areaCases.map((c) => {
        const rel = `e2e/web/${c.id}-auto.spec.ts`;
        fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
        fs.writeFileSync(path.join(ws, rel), authoringSpecFor(c, kind));
        return {
          case_id: c.id,
          spec_path: rel,
          state: 'verified',
          run_id: `run-${c.id}`,
          evidence: 'passed live',
          checked_rules: ['R1'],
        };
      });
      return ok({ kind, area: req.area, specs });
    }
    throw new Error(`unexpected role in spec-publish authoring test: ${req.role.id}`);
  });
  const adapters: AdapterRegistry = { opencode: fake, fake };
  const baseOptions = (): EngineOptions => ({
    workspaceDir: ws,
    adapters,
    concurrency: 1,
    autoAcceptStrategy: false,
    // The fake automation roles run nothing, so there is no live target to check.
    preflight: false,
  });

  const paused = await runPipeline({ ...baseOptions(), loop: 'authoring' });
  assert.equal(paused.status, 'awaiting_decision', paused.message);
  assert.equal(paused.stage, 'awaiting_strategy_decision');
  decideItem(controlDirFor(ws), 'dec-strategy', 'approved', 'human:owner', 'approved in spec publish test');
  const authored = await runPipeline({ ...baseOptions(), loop: 'authoring' });
  assert.equal(authored.status, 'completed', authored.message);
  assert.equal(authored.stage, 'automation');
  assert.equal(paused.state?.executionSummary, undefined);

  const targetRepo = path.join(root, 'application-repo');
  initGitRepo(targetRepo);
  // Authoring output has no verify stamp yet: requireVerified must refuse it,
  // while the default publication path accepts verified automation output.
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/authoring', commit: true, requireVerified: true }),
    /verify stamp is missing/,
  );
  const result = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/authoring',
    commit: true,
  });
  assert.equal(result.plan.specs.length, 2);
  assert.deepEqual(result.plan.specs.map((spec) => spec.action), ['add', 'add']);
  assert.match(result.commitSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'qa/authoring');
  for (const rel of ['e2e/web/signin-001-auto.spec.ts', 'e2e/web/authapi-001-auto.spec.ts']) {
    const targetBytes = fs.readFileSync(path.join(targetRepo, rel));
    assert.deepEqual(targetBytes, fs.readFileSync(path.join(ws, rel)));
  }
  assert.match(result.proposal.title, /^qa: publish 2 approved specs/);
  if (ticket) assert.ok(result.proposal.summary.tickets.includes(ticket));
  assert.equal(fs.existsSync(specPublicationsPath(ws)), true);
});

// ---------------------------------------------------------------- CLI

test('CLI main and subprocess publish-specs: exit codes 0/2/3 and --json stdout purity', async (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo } = setupBasic(root);
  initGitRepo(targetRepo);

  // main(): dry-run JSON succeeds with exit 0 and parseable stdout only.
  const dry = await captureMain([
    'publish-specs',
    '--workspace', ws,
    '--target-repo', targetRepo,
    '--branch', 'qa/cli',
    '--dry-run',
    '--json',
  ]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.stderr, '');
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.proposal.summary.total, 1);

  // main(): apply + commit + json.
  const applied = await captureMain([
    'publish-specs',
    '--workspace', ws,
    '--target-repo', targetRepo,
    '--branch', 'qa/cli',
    '--commit',
    '--json',
  ]);
  assert.equal(applied.code, 0, applied.stderr);
  const appliedJson = JSON.parse(applied.stdout);
  assert.equal(appliedJson.applied, true);
  assert.match(appliedJson.commitSha, /^[0-9a-f]{40}$/);
  assert.equal(fs.existsSync(path.join(targetRepo, 'e2e/web/auth-001-auto.spec.ts')), true);

  // main(): blocked by pending audit-flag -> exit 2.
  writeDecisions(ctrl, [
    strategyItem('approved'),
    decisionItem('dec-audit-block', 'audit-flag', { target_ref: 'case:auth-001' }),
  ]);
  const blocked = await captureMain(['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run']);
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /blocked by pending decision/);

  // Subprocess dry-run while blocked exits 2.
  const subBlocked = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(subBlocked.status, 2, subBlocked.stderr);
  assert.match(subBlocked.stderr, /v2 error:/);

  // Restore the approved strategy for the remaining success-path checks.
  writeDecisions(ctrl, [strategyItem('approved')]);
  const subDry = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run', '--json'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(subDry.status, 0, subDry.stderr);
  const subJson = JSON.parse(subDry.stdout);
  assert.equal(subJson.dryRun, true);
  assert.equal(subJson.proposal.summary.total, 1);

  writeDecisions(ctrl, [
    strategyItem('approved'),
    decisionItem('dec-audit-block', 'audit-flag', { target_ref: 'case:auth-001' }),
  ]);

  // main(): invalid flag / missing required flags / bad branch -> exit 3.
  for (const argv of [
    ['publish-specs', '--workspace', ws],
    ['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run', '--bogus'],
    ['publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run', '--branch', 'main'],
    ['publish-specs', '--workspace', path.join(root, 'missing'), '--target-repo', targetRepo, '--dry-run'],
  ]) {
    const result = await captureMain(argv);
    assert.equal(result.code, 3, `${argv.join(' ')}: ${result.stderr}`);
  }

  // --help for publish-specs exits 0 and lists the command and key flags.
  const help = await captureMain(['publish-specs', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.stderr, /publish-specs --workspace <dir> --target-repo <dir>/);
  for (const flag of ['--branch', '--base-branch', '--spec-prefix', '--case', '--area', '--dry-run', '--commit', '--no-git', '--allow-dirty', '--allow-existing-branch', '--allow-default-branch', '--require-verified', '--json']) {
    assert.ok(help.stderr.includes(flag), `usage lacks ${flag}`);
  }

  const subInvalid = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'publish-specs', '--workspace', ws, '--target-repo', targetRepo, '--dry-run', '--branch', 'main'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(subInvalid.status, 3, subInvalid.stderr);
  assert.match(subInvalid.stderr, /v2 error:/);

  const subHelp = spawnSync(process.execPath, ['v2/cli.ts', '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(subHelp.status, 0);
  assert.ok(subHelp.stderr.includes('publish-specs'));
  assert.ok(subHelp.stderr.includes('--target-repo'));
});

// ---------------------------------------------------------------- review regressions (#222 stage 1)

test('options that would be silently ignored are refused; outDir must not overlap the target or workspace', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo } = setupBasic(root);
  initGitRepo(targetRepo);

  assert.throws(
    () => planSpecPublication(ws, { targetRepo, branch: 'qa/x', dryRun: true, commit: true }),
    /commit cannot be combined with dryRun/,
  );
  for (const flag of ['allowDirty', 'allowExistingBranch'] as const) {
    assert.throws(
      () => planSpecPublication(ws, { targetRepo, noGit: true, [flag]: true }),
      new RegExp(`${flag} cannot be combined with noGit`),
    );
  }
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true, allowDefaultBranch: true }), /allowDefaultBranch needs a branch/);

  for (const argv of [
    ['--branch', 'qa/x', '--dry-run', '--commit'],
    ['--no-git', '--allow-dirty'],
    ['--no-git', '--allow-existing-branch'],
    ['--no-git', '--commit'],
  ]) {
    const cli = await captureMain(['publish-specs', '--workspace', ws, '--target-repo', targetRepo, ...argv]);
    assert.equal(cli.code, 3, argv.join(' '));
  }

  for (const outDir of [path.join(targetRepo, 'proposal'), path.join(ws, 'proposal'), path.dirname(targetRepo)]) {
    await assert.rejects(
      () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/out', outDir }),
      /outDir must not overlap/,
      outDir,
    );
    await assert.rejects(() => publishApprovedSpecs(ws, { targetRepo, dryRun: true, outDir }), /outDir must not overlap/, outDir);
  }
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  assert.equal(fs.existsSync(path.join(targetRepo, 'proposal')), false);
});

test('git apply keeps pre-staged unrelated changes out of the commit (allowDirty)', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo, specPath } = setupBasic(root);
  initGitRepo(targetRepo);
  writeText(path.join(targetRepo, 'staged.txt'), 'owner work in progress\n');
  git(targetRepo, ['add', 'staged.txt']);

  const result = await publishApprovedSpecs(ws, { targetRepo, branch: 'qa/staged', commit: true, allowDirty: true });
  assert.match(result.commitSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(targetRepo, ['show', '--name-only', '--pretty=format:', 'HEAD']).trim(), specPath);
  assert.match(git(targetRepo, ['status', '--porcelain']), /^A {2}staged\.txt$/m);
});

test('git apply re-plans against the checked-out branch, so a spec present only on the planning checkout is still written', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo, specPath } = setupBasic(root);
  const initial = initGitRepo(targetRepo);
  git(targetRepo, ['branch', 'release', initial]);
  // main already has the identical spec; the release base does not.
  writeText(path.join(targetRepo, specPath), fs.readFileSync(path.join(ws, specPath), 'utf8'));
  git(targetRepo, ['add', specPath]);
  git(targetRepo, ['commit', '-q', '-m', 'spec on main']);
  assert.equal(planSpecPublication(ws, { targetRepo, branch: 'qa/rel', dryRun: true }).specs[0].action, 'unchanged');

  const result = await publishApprovedSpecs(ws, { targetRepo, branch: 'qa/rel', baseBranch: 'release', commit: true });
  assert.deepEqual(result.plan.specs.map((spec) => [spec.action, spec.targetSha256]), [['add', null]]);
  assert.equal(result.proposal.summary.added, 1);
  assert.equal(git(targetRepo, ['rev-parse', 'HEAD~1']), initial);
  assert.equal(git(targetRepo, ['show', '--name-only', '--pretty=format:', 'HEAD']).trim(), specPath);
  const ledger = JSON.parse(fs.readFileSync(specPublicationsPath(ws), 'utf8'));
  assert.equal(ledger.publications[0].files[0].action, 'add');
  assert.equal(ledger.publications[0].contentHash, result.proposal.contentHash);
});

test('git apply: existing branch must contain baseBranch; unborn HEAD is refused; GIT_DIR cannot redirect git', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo } = setupBasic(root);
  const initial = initGitRepo(targetRepo);
  git(targetRepo, ['branch', 'qa/old', initial]);
  git(targetRepo, ['checkout', '-q', '-b', 'release']);
  writeText(path.join(targetRepo, 'RELEASE.md'), 'release\n');
  git(targetRepo, ['add', 'RELEASE.md']);
  git(targetRepo, ['commit', '-q', '-m', 'release marker']);
  git(targetRepo, ['checkout', '-q', 'main']);

  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/old', baseBranch: 'release', allowExistingBranch: true }),
    /existing branch qa\/old does not contain base branch release/,
  );
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/old', baseBranch: 'no-such-base', allowExistingBranch: true }),
    /base branch does not resolve/,
  );
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  const reused = await publishApprovedSpecs(ws, { targetRepo, branch: 'qa/old', baseBranch: 'main', allowExistingBranch: true, commit: true });
  assert.match(reused.commitSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(targetRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'qa/old');

  // Unborn HEAD: no base commit for a pull request.
  const unborn = path.join(root, 'unborn');
  fs.mkdirSync(unborn);
  git(unborn, ['init', '-q', '-b', 'main']);
  await assert.rejects(() => publishApprovedSpecs(ws, { targetRepo: unborn, branch: 'qa/new' }), /unborn HEAD/);
  assert.equal(fs.existsSync(path.join(unborn, 'e2e')), false);

  // A GIT_DIR in the caller's environment must not redirect the git calls.
  const decoy = path.join(root, 'decoy');
  const decoyHead = initGitRepo(decoy);
  const fresh = path.join(root, 'fresh');
  initGitRepo(fresh);
  const savedGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(decoy, '.git');
  let redirected;
  try {
    redirected = await publishApprovedSpecs(ws, { targetRepo: fresh, branch: 'qa/env', commit: true });
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedGitDir;
  }
  assert.equal(git(fresh, ['rev-parse', '--abbrev-ref', 'HEAD']), 'qa/env');
  assert.equal(git(fresh, ['rev-parse', 'HEAD']), redirected.commitSha);
  assert.equal(git(decoy, ['rev-parse', 'HEAD']), decoyHead);
  assert.equal(git(decoy, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
});

test('git apply into a monorepo subfolder works; a workspace inside the target git repository is refused', async (t) => {
  const root = makeRoot(t);
  const { ws, specPath } = setupBasic(root);
  const mono = path.join(root, 'mono');
  initGitRepo(mono);
  const appDir = path.join(mono, 'apps', 'web');
  writeText(path.join(appDir, 'package.json'), '{}\n');
  git(mono, ['add', '.']);
  git(mono, ['commit', '-q', '-m', 'app']);

  const result = await publishApprovedSpecs(ws, { targetRepo: appDir, branch: 'qa/sub', commit: true });
  assert.match(result.commitSha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(mono, ['show', '--name-only', '--pretty=format:', 'HEAD']).trim(), `apps/web/${specPath}`);
  assert.equal(fs.existsSync(path.join(appDir, specPath)), true);

  // The workspace sits inside the target's git top-level (the repository is
  // the common root); the target folder itself does not overlap it.
  const outerRoot = makeRoot(t);
  const { ws: innerWs } = setupBasic(outerRoot);
  const innerTarget = path.join(outerRoot, 'app');
  initGitRepo(outerRoot);
  fs.mkdirSync(innerTarget);
  await assert.rejects(
    () => publishApprovedSpecs(innerWs, { targetRepo: innerTarget, branch: 'qa/inner', allowDirty: true }),
    /workspace must not be inside the target git repository/,
  );
});

test('a failing commit reports the branch state and never pushes; connector failure and receipts are recorded safely', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo, specPath } = setupBasic(root);
  initGitRepo(targetRepo);
  const hooks = path.join(targetRepo, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  git(targetRepo, ['config', 'core.hooksPath', hooks]);
  fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho refused by hook >&2\nexit 1\n', { mode: 0o755 });
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/hook', commit: true }),
    (error: unknown) =>
      error instanceof Error &&
      /git commit failed/.test(error.message) &&
      /now on branch qa\/hook/.test(error.message) &&
      error.message.includes(path.join(targetRepo, specPath)) &&
      /nothing was pushed/.test(error.message),
  );
  assert.equal(fs.existsSync(specPublicationsPath(ws)), false);

  // Connector: a failure is recorded in the ledger before it surfaces.
  const plainTarget = path.join(root, 'plain');
  fs.mkdirSync(plainTarget);
  const failing: PullRequestConnector = {
    async createPullRequest() {
      throw new Error('provider down\nretry later');
    },
  };
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo: plainTarget, noGit: true, prConnector: failing }),
    /pull request connector failed: provider down retry later \(publication recorded in the ledger\)/,
  );
  let ledger = JSON.parse(fs.readFileSync(specPublicationsPath(ws), 'utf8'));
  assert.equal(ledger.publications.length, 1);
  assert.equal(ledger.publications[0].prError, 'provider down retry later');
  assert.equal(ledger.publications[0].prReceipt, undefined);

  // Receipts keep only documented fields, as single-line text.
  const noisy: PullRequestConnector = {
    async createPullRequest() {
      return { provider: 'fixture‮', url: 'https://example.test/pr/2\n[x](javascript:alert(1))', id: 7, extra: 'dropped', nested: { deep: true } };
    },
  };
  const second = await publishApprovedSpecs(ws, { targetRepo: plainTarget, noGit: true, prConnector: noisy });
  assert.deepEqual(second.prResult, { provider: 'fixture', url: 'https://example.test/pr/2 [x](javascript:alert(1))', id: 7 });
  ledger = JSON.parse(fs.readFileSync(specPublicationsPath(ws), 'utf8'));
  assert.deepEqual(ledger.publications[1].prReceipt, second.prResult);
});

test('PR title and commit subject carry only plain ticket keys; spec tickets come from the header line only', async (t) => {
  const root = makeRoot(t);
  const { ws } = makeWorkspace(root);
  const injected = 'TM-7](https://example.test) | <b>x</b>\n# heading';
  writeCasesFile(ws, 'auth', [makeCase('auth-001', { area: 'auth', tickets: ['TM-1', injected] })]);
  const specPath = 'e2e/web/auth-001-auto.spec.ts';
  writeSpecFile(ws, specPath, `${defaultSpec('auth-001', { tickets: ['TM-1'] })}// tickets: TM-999\n`);
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [autoEntry('auth-001', specPath)]);
  const targetRepo = path.join(root, 'target-app');
  initGitRepo(targetRepo);

  const result = await publishApprovedSpecs(ws, { targetRepo, branch: 'qa/title', commit: true });
  assert.equal(result.proposal.title, 'qa: publish 1 approved spec (TM-1)');
  assert.equal(git(targetRepo, ['log', '-1', '--pretty=%B']).trim(), 'qa: publish 1 approved spec (TM-1)');
  assert.deepEqual(result.proposal.summary.tickets, [injected, 'TM-1'].sort());
  assert.equal(result.proposal.summary.tickets.includes('TM-999'), false);
  const md = result.proposal.markdown;
  assert.equal(md.includes('\n# heading'), false);
  assert.equal(md.includes('<b>'), false);
  assert.match(md, /`TM-7\]\(https:\/\/example\.test\) \\\| &lt;b&gt;x&lt;\/b&gt; # heading`/);
});

test('Stage 2 regressions (MUST-FIX-1, MUST-FIX-4, MUST-FIX-5, SHOULD-FIX-1): flow-verified testids, subset requireVerified, unstamped work, stale/reopened jobs, clarification/bug blockers, local helper imports', (t) => {
  const root = makeRoot(t);
  const { ws, ctrl, targetRepo } = setupBasic(root);

  // 1. MUST-FIX-1: needs-flow-verification testid in controlDir/testability/pre-flow.json passes after Stage 6b strips work/testability.json,
  //    and is revoked if work/testability-post-flow.json settles it as testid-request.
  const flowCase: TestCase = {
    ...makeCase('auth-001', { area: 'auth', tickets: ['TM-1'] }),
    steps: [
      {
        kind: 'setup',
        action: 'click submit',
        expected: 'next screen opens',
        sources: ['PRD §1.1'],
        items: [{ id: 'auth-001.1.a', kind: 'setup', text: 'submit clicked', source: 'PRD §1.1' }],
        ui_testids: ['email-input'],
      },
      {
        kind: 'check',
        action: 'verify dynamic banner',
        expected: 'banner visible',
        sources: ['PRD §1.1'],
        items: [{ id: 'auth-001.2.a', kind: 'expectation', text: 'banner visible', source: 'PRD §1.1' }],
        ui_testids: ['dynamic-banner-text'],
      },
    ],
  };
  writeCasesFile(ws, 'auth', [flowCase]);
  const flowSpec = [
    '// case: auth-001',
    '// tickets: [TM-1]',
    '// name: auth-001 flow',
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "test('auth-001', async ({ page }) => {",
    "  await expect(page.getByTestId('email-input'), 'auth-001.1.a').toBeVisible();",
    "  await page.getByTestId('email-input').click();",
    "  await expect(page.getByTestId('dynamic-banner-text'), 'auth-001.2.a').toBeVisible();",
    '});',
    '',
  ].join('\n');
  writeSpecFile(ws, 'e2e/web/auth-001-auto.spec.ts', flowSpec);
  writeAutomation(ws, 'web-auth.json', 'web', 'auth', [autoEntry('auth-001', 'e2e/web/auth-001-auto.spec.ts')]);
  // Post-Stage 6b: work/testability.json stripped needs-flow-verification, while controlDir/testability/pre-flow.json keeps it.
  writeJson(path.join(ws, 'work', 'testability.json'), { decisions: [] });
  writeJson(path.join(ctrl, 'testability', 'pre-flow.json'), {
    decisions: [{ test_id: 'dynamic-banner-text', screen: '/signin', blocks_cases: ['auth-001'], verdict: 'needs-flow-verification', reason: 'after submit' }],
  });
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true }).specs.length, 1);

  // If Stage 6b settles it as testid-request, exemption is revoked and lint fails closed.
  writeJson(path.join(ws, 'work', 'testability-post-flow.json'), {
    decisions: [{ test_id: 'dynamic-banner-text', screen: '/signin', blocks_cases: ['auth-001'], verdict: 'testid-request', reason: 'missing' }],
  });
  assert.throws(() => planSpecPublication(ws, { targetRepo, dryRun: true }), /spec failed lint/);
  fs.rmSync(path.join(ws, 'work', 'testability-post-flow.json'));

  // 2. MUST-FIX-4: requireVerified rejects un-executed case from subset run & extra unstamped work file.
  writeVerifyStamp(ws, ctrl);
  recordExecution(ws, {}); // auth-001 not executed
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }),
    /requireVerified demands a passing execution outcome/,
  );
  recordExecution(ws, { 'auth-001': 'passed' });
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }).specs.length, 1);
  writeJson(path.join(ws, 'work', 'triage.json'), { findings: [], drafts: [] });
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true, requireVerified: true }),
    /unstamped work artifact present: work\/triage\.json/,
  );
  fs.rmSync(path.join(ws, 'work', 'triage.json'));

  // 3. MUST-FIX-5: reopened auditor blocks publication; pending clarification matching source blocks; pending bug matching ticket_key blocks.
  const state = readState(ws);
  (state.jobs as Record<string, unknown>)['auditor:auth'] = { jobId: 'auditor:auth', status: 'pending' };
  writeState(ws, state);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true }),
    /auditor:auth is pending/,
  );
  delete (state.jobs as Record<string, unknown>)['auditor:auth'];
  writeState(ws, state);

  writeDecisions(ctrl, [
    strategyItem('approved'),
    {
      id: 'dec-clar-1',
      stage: 'findings',
      kind: 'clarification',
      title: 'Clarify PRD §1.1',
      status: 'pending',
      decided_by: null,
      decided_at: null,
      rationale: null,
      payload: { failing_cases: [], violated_sources: ['PRD §1.1'] },
    },
  ]);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true }),
    (err: unknown) => err instanceof SpecPublicationBlockedError && err.blockingIds.includes('dec-clar-1'),
  );

  writeDecisions(ctrl, [
    strategyItem('approved'),
    {
      id: 'dec-bug-tk',
      stage: 'findings',
      kind: 'bug',
      title: 'Bug on TM-1',
      status: 'pending',
      decided_by: null,
      decided_at: null,
      rationale: null,
      payload: { failing_cases: [], ticket_key: 'TM-1' },
    },
  ]);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true }),
    (err: unknown) => err instanceof SpecPublicationBlockedError && err.blockingIds.includes('dec-bug-tk'),
  );
  writeDecisions(ctrl, [strategyItem('approved')]);

  // 4. SHOULD-FIX-1: spec importing an unpublished local helper fails closed unless helper exists in targetRepo.
  writeSpecFile(ws, 'e2e/web/local-helper.ts', 'export const ok = true;\n');
  const helperSpec = [
    '// case: auth-001',
    '// tickets: [TM-1]',
    '// name: auth-001 helper',
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "import { ok } from './local-helper.ts';",
    "test('auth-001', async ({ page }) => {",
    "  void ok;",
    "  await expect(page.getByTestId('email-input'), 'auth-001.1.a').toBeVisible();",
    "  await page.getByTestId('email-input').click();",
    "  await expect(page.getByTestId('dynamic-banner-text'), 'auth-001.2.a').toBeVisible();",
    '});',
    '',
  ].join('\n');
  writeSpecFile(ws, 'e2e/web/auth-001-auto.spec.ts', helperSpec);
  assert.throws(
    () => planSpecPublication(ws, { targetRepo, dryRun: true }),
    /imports local helper "\.\/local-helper\.ts"/,
  );
  fs.mkdirSync(path.join(targetRepo, 'e2e', 'web'), { recursive: true });
  fs.writeFileSync(path.join(targetRepo, 'e2e', 'web', 'local-helper.ts'), 'export const ok = true;\n');
  assert.equal(planSpecPublication(ws, { targetRepo, dryRun: true }).specs.length, 1);
});

test('Stage 2 regressions (MUST-FIX-2, MUST-FIX-3, SHOULD-FIX-2..4): dirty target spec guard, monorepo outDir guard, noGit branch rejection, baseBranch proposal diff, receipt URL redaction, dryRun outDir', async (t) => {
  const root = makeRoot(t);
  const { ws, targetRepo } = setupBasic(root);
  initGitRepo(targetRepo);

  // SHOULD-FIX-2: --no-git rejects branch, baseBranch, allowDefaultBranch.
  assert.throws(() => planSpecPublication(ws, { targetRepo, noGit: true, branch: 'qa/x' }), /branch cannot be combined with noGit/);
  assert.throws(() => planSpecPublication(ws, { targetRepo, noGit: true, baseBranch: 'main' }), /baseBranch cannot be combined with noGit/);
  assert.throws(() => planSpecPublication(ws, { targetRepo, noGit: true, allowDefaultBranch: true }), /allowDefaultBranch cannot be combined with noGit/);

  // SHOULD-FIX-4: dryRun with outDir returns outDir.
  const dryOut = path.join(root, 'dry-out');
  const dryRes = await publishApprovedSpecs(ws, { targetRepo, dryRun: true, outDir: dryOut });
  assert.equal(dryRes.outDir, dryOut);

  // MUST-FIX-3: --out inside a monorepo git top-level (outside target subfolder) is refused before creating it.
  const mono = path.join(root, 'mono');
  const appSub = path.join(mono, 'apps', 'web');
  fs.mkdirSync(appSub, { recursive: true });
  initGitRepo(mono);
  const monoOut = path.join(mono, 'proposals');
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo: appSub, branch: 'qa/mono', outDir: monoOut }),
    /outDir must not be inside the target git repository/,
  );
  assert.equal(fs.existsSync(monoOut), false, 'failed preflight must not create outDir inside target git repo');

  // MUST-FIX-2: even with allowDirty, dirty/untracked target spec path is refused before writing.
  const targetSpecAbs = path.join(targetRepo, 'e2e/web/auth-001-auto.spec.ts');
  fs.mkdirSync(path.dirname(targetSpecAbs), { recursive: true });
  fs.writeFileSync(targetSpecAbs, '// local uncommitted edit\n');
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/dirty-spec', allowDirty: true, commit: true }),
    /target spec path\(s\) have uncommitted or untracked changes/,
  );
  assert.equal(fs.readFileSync(targetSpecAbs, 'utf8'), '// local uncommitted edit\n', 'uncommitted target spec must not be clobbered');
  fs.rmSync(targetSpecAbs);

  // SHOULD-FIX-3: retry after transient connector failure diffs proposal against baseBranch (still 1 added),
  // skips connector on brand-new 0-commit branch, and strips URL basic-auth credentials in receipt.
  let connectorCalls = 0;
  const flaky: PullRequestConnector = {
    async createPullRequest() {
      connectorCalls += 1;
      throw new Error('503 temporary');
    },
  };
  await assert.rejects(
    () => publishApprovedSpecs(ws, { targetRepo, branch: 'qa/retry', baseBranch: 'main', commit: true, prConnector: flaky }),
    /pull request connector failed/,
  );
  assert.equal(connectorCalls, 1);

  let seenProposalAdded = -1;
  const recovering: PullRequestConnector = {
    async createPullRequest(proposal) {
      seenProposalAdded = proposal.summary.added;
      const credUrl = ['https://', 'bot:pass', '@example.test/org/app/pull/42'].join('');
      return { provider: 'forge', id: '42', url: credUrl };
    },
  };
  const retried = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/retry',
    baseBranch: 'main',
    allowExistingBranch: true,
    commit: true,
    prConnector: recovering,
  });
  assert.equal(seenProposalAdded, 1, 'proposal on retry must diff against baseBranch (1 added), not branch HEAD');
  assert.equal(retried.prResult?.url, 'https://example.test/org/app/pull/42', 'basic-auth credentials must be stripped from receipt URL');

  // Brand-new branch created directly from qa/retry where all specs are already unchanged -> skip prConnector (no 0-commit PR).
  let emptyPrCalls = 0;
  const noopConnector: PullRequestConnector = {
    async createPullRequest() {
      emptyPrCalls += 1;
      return { provider: 'forge', id: '99' };
    },
  };
  const unchangedRes = await publishApprovedSpecs(ws, {
    targetRepo,
    branch: 'qa/noop',
    baseBranch: 'qa/retry',
    commit: true,
    prConnector: noopConnector,
  });
  assert.equal(unchangedRes.commitSha, null);
  assert.equal(emptyPrCalls, 0, 'prConnector must not open an empty 0-commit PR');
});
