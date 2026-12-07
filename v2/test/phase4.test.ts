import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../../control/lib.ts';
import { initWorkspace, controlDirFor } from '../orchestrator/workspace.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { exportBundle, mapBugDraftToRegistry } from '../export-bundle.ts';
import { loadArmSnapshot, renderComparisonMarkdown } from '../compare.ts';
import { FakeAdapter, EMPTY_USAGE, type AdapterRegistry, type JobRequest } from '../adapters/index.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('mapBugDraftToRegistry maps catalog-free discoveries to registry IDs without exposing catalog to agents', () => {
  const mappedByCase = mapBugDraftToRegistry({
    id: 'd-1',
    kind: 'bug',
    title: 'Cart badge does not refresh after removing line',
    failing_cases: ['cart-001'],
    violated_sources: ['PRD §4.3'],
    expected_behavior: 'Badge updates to remaining units',
    observed_symptom: 'Badge still shows previous count after removal',
    evidence_refs: ['work/evidence/cart-001.json'],
    body: 'Cart badge stale',
  });
  assert.equal(mappedByCase.matched_registry_id, 'WEB-cart-badge-stale');

  const unmapped = mapBugDraftToRegistry({
    id: 'd-2',
    kind: 'bug',
    title: 'Completely novel layout glitch',
    failing_cases: ['novel-999'],
    violated_sources: ['PRD §1.1'],
    expected_behavior: 'Button aligned',
    observed_symptom: 'Button overlaps footer',
    evidence_refs: ['work/evidence/novel-999.json'],
    body: 'Overlap',
  });
  assert.equal(unmapped.matched_registry_id, null);
  assert.equal(unmapped.mapped_about, 'novel-999');
});

test('exportBundle produces a bundle that grades cleanly through scripts/score.ts and compares with v1', async () => {
  const parent = tmpDir('v2-p4-e2e-');
  const ws = path.join(parent, 'ws');
  const bundleDir = path.join(parent, 'bundle');
  const v1Dir = path.join(parent, 'v1');
  try {
    initWorkspace('baseline-clean', ws);
    const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
      tickets: Array<{ key: string; status: string; type: string }>;
    };
    const activeKeys = tracker.tickets.filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task').map((t) => t.key);

    const fake = new FakeAdapter((req: JobRequest) => {
      const base = { usage: { ...EMPTY_USAGE('fake'), costUsd: 0.05, turns: 2, durationMs: 1200 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
      if (req.role.id === 'watcher') {
        const wd = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as { changedTickets?: Array<{ key: string }> };
        return {
          status: 'ok' as const,
          parsed: {
            date: '2026-03-09',
            tickets: (wd.changedTickets ?? []).map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'ok', next_step: 'none' })),
            chat: [],
            quoted_instructions: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'strategist') {
        return {
          status: 'ok' as const,
          parsed: {
            groups: [
              { id: 'sign-in', area: 'auth', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1', 'TM-101'], test_types: ['smoke', 'regression', 'api'], why: 'entry' },
              { id: 'checkout-flow', area: 'checkout', title: 'Checkout', inputs: ['PRD §6.1', 'API §5.2', 'DESIGN checkout D3'], test_types: ['smoke', 'regression', 'api'], why: 'money' },
              { id: 'cart-limit', area: 'cart', title: 'Cart', inputs: ['PRD §4.2', 'API §3.2', 'DESIGN cart D1'], test_types: ['regression', 'api'], why: 'limits' },
              { id: 'order-tracking', area: 'order', title: 'Tracking', inputs: ['PRD §7.3', 'API §8.1', 'DESIGN-NOTES §5.2', 'TM-108'], test_types: ['regression', 'api'], why: 'tracking' },
            ],
            excluded: activeKeys.filter((k) => k !== 'TM-101' && k !== 'TM-108').map((k) => ({ input: k, why: 'test subset' })),
          },
          ...base,
        };
      }
      if (req.role.id === 'analyst') {
        const strat = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'strategy.json'), 'utf8')) as {
          groups: Array<{ id: string; area: string; inputs: string[]; test_types: string[] }>;
        };
        const g = strat.groups.find((x) => x.area === req.area)!;
        const apiSources = g.inputs.filter((i) => i.startsWith('API '));
        const allStmtInputs = g.inputs.filter((i) => !/^TM-\d+$/.test(i));
        const rules = allStmtInputs.map((src, i) => ({
          rule_id: `R-${req.area}-${i + 1}`,
          source: src,
          condition: `condition for ${src}`,
          expected: `expected for ${src}`,
        }));
        const prefix = req.area === 'auth' ? 'signin' : req.area!;
        return {
          status: 'ok' as const,
          parsed: {
            area: req.area!,
            rules,
            cases: [
              {
                id: `${prefix}-001`,
                title: `${req.area} UI check`,
                type: g.test_types.includes('smoke') ? 'smoke' : 'regression',
                suite: 'regression',
                group: g.id,
                tickets: [],
                status: 'ready',
                covers_rules: rules.map((r) => r.rule_id),
                can_fail_rationale: 'Fails if rule broken',
                steps: [
                  {
                    kind: 'check',
                    action: 'check screen',
                    expected: 'matches source',
                    sources: [allStmtInputs[0]],
                    items: [{ id: `${prefix}-001.1.a`, kind: 'expectation', text: 'screen matches source', source: allStmtInputs[0] }],
                  },
                ],
              },
              {
                id: `${prefix}-002`,
                title: `${req.area} API check`,
                type: 'api',
                suite: 'regression',
                group: g.id,
                tickets: [],
                status: 'ready',
                covers_rules: rules.map((r) => r.rule_id),
                can_fail_rationale: 'Fails if API rule broken',
                steps: apiSources.map((src, sIdx) => ({
                  kind: 'check',
                  action: `call ${src}`,
                  expected: '200',
                  sources: [src],
                  items: [{ id: `${prefix}-002.${sIdx + 1}.a`, kind: 'expectation', text: `API ${src} returns 200`, source: src }],
                })),
              },
            ],
            clarifications: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
        const kind = req.role.id === 'automation-api' ? 'api' : 'web';
        const areaCases = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'cases', `${req.area}.json`), 'utf8')) as {
          cases: Array<{ id: string; type: string; covers_rules: string[]; steps: Array<{ items: Array<{ id: string }> }> }>;
        };
        const mine = areaCases.cases.filter((c) => (kind === 'api' ? c.type === 'api' : c.type !== 'api'));
        return {
          status: 'ok' as const,
          parsed: {
            kind,
            area: req.area!,
            specs: mine.map((c) => {
              const rel = `e2e/web/${c.id}-test.spec.ts`;
              const asserts = c.steps
                .flatMap((s) => s.items)
                .map((it) => `  expect(res.status, '${it.id}').toBe(200);`)
                .join('\n');
              fs.writeFileSync(
                path.join(ws, rel),
                `// case: ${c.id}\n// tickets: [none]\n// name: t\n// tags: [regression]\ntest('${c.id}', async () => {\n${asserts}\n});\n`,
              );
              return { case_id: c.id, spec_path: rel, state: 'verified' as const, evidence: 'ok', checked_rules: c.covers_rules };
            }),
          },
          ...base,
        };
      }
      if (req.role.id === 'auditor') {
        return {
          status: 'ok' as const,
          parsed: {
            auditor_model: 'gemini-4-neon',
            verdict: 'agree',
            checks_performed: { cases_checked: 8, specs_checked: 8, findings_checked: 0 },
            disagreements: [],
            summary: 'All clean.',
          },
          ...base,
        };
      }
      throw new Error(`unexpected role: ${req.role.id}`);
    });

    const registry: AdapterRegistry = { opencode: fake, fake };
    const run = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      autoAcceptStrategy: true,
      suiteExecutor: async () => [
        { caseId: 'signin-001', ok: true },
        { caseId: 'signin-002', ok: true },
        { caseId: 'checkout-001', ok: true },
        { caseId: 'checkout-002', ok: true },
        { caseId: 'cart-001', ok: true },
        { caseId: 'cart-002', ok: true },
        { caseId: 'order-001', ok: true },
        { caseId: 'order-002', ok: true },
      ],
    });
    assert.equal(run.status, 'completed');

    // Export v2 bundle and grade with the REAL scripts/score.ts!
    const exp = exportBundle(ws, bundleDir);
    assert.equal(exp.trackerTampered, false);

    const scoreProc = spawnSync(
      'node',
      ['scripts/score.ts', '--scenario', 'baseline-clean', '--bundle', bundleDir, '--out', bundleDir],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(scoreProc.status, 0, `score.ts failed: ${scoreProc.stderr || scoreProc.stdout}`);

    const card = JSON.parse(fs.readFileSync(path.join(bundleDir, 'scorecard.json'), 'utf8')) as {
      score: number;
      verdict: string;
    };
    assert.equal(card.verdict, 'PASS');
    assert.equal(card.score, 100);

    // Compare against a synthetic v1 snapshot
    fs.mkdirSync(v1Dir, { recursive: true });
    fs.writeFileSync(
      path.join(v1Dir, 'scorecard.json'),
      JSON.stringify({
        scenario: 'baseline-clean',
        score: 67,
        verdict: 'PASS',
        checks: { source_share: { applicable: true, got: 323, of: 323 }, strategy: { applicable: true, got: 8, of: 8 }, precision: { applicable: true, got: 0, of: 1 } },
        coverage: { ready: 134, run: 98 },
      }),
    );
    fs.writeFileSync(path.join(v1Dir, 'cost.json'), JSON.stringify({ totalUsd: 7.47, totalDurationMs: 1380000, totalTurns: 180 }));
    // Copy v2 audit.json alongside bundle for compare
    fs.copyFileSync(path.join(ws, 'work', 'audit.json'), path.join(bundleDir, 'audit.json'));

    const md = renderComparisonMarkdown(loadArmSnapshot('v1', v1Dir), loadArmSnapshot('v2', bundleDir));
    assert.ok(md.includes('100 (PASS)'));
    assert.ok(md.includes('67 (PASS)'));
    assert.ok(md.includes('gemini-4-neon'));
    assert.ok(fs.existsSync(path.join(controlDirFor(ws), 'verify-stamp.json')));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
