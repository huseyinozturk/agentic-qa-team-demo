// #250 part A: the target pre-flight, the served-bundle drift check and the
// shared infra_error contract. Deterministic and $0: local fake servers (and
// the real ClearLedger server), fake adapters, no model call.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkBundleApi, fetchServedBundle, readDistBundle } from '../../control/web-bundle.ts';
import { main } from '../cli.ts';
import { upsertDecision } from '../inbox.ts';
import { runKillMatrix, type FlagController } from '../evals/kill-matrix.ts';
import { runPipeline, type EngineOptions } from '../orchestrator/engine.ts';
import { INFRA_ERROR_CODES, InfraError, isInfraError, isInfraErrorRecord } from '../orchestrator/infra-error.ts';
import { checkBundleDrift, runPreflight, skippedPreflight, type PreflightInput } from '../orchestrator/preflight.ts';
import { BrokerCaseRunner, executeLiveWebSuite, rerunFailingCases, type RunRecord } from '../orchestrator/runner.ts';
import { approveRepairProposal, reopenRepairTransition } from '../orchestrator/repair-transition.ts';
import { evaluateRepairProposal } from '../orchestrator/repair.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { loadBuiltinTokenMartProfile, loadTargetProfile, validateTargetProfile, type TargetProfile } from '../profile.ts';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import type { TestCase } from '../schemas.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Another stack's backend: what a bundle from a shared web/dist pointed at.
const FOREIGN_API = 'http://127.0.0.1:64136';

// ---------------------------------------------------------------- fake target

type FakeWeb = { js: string; script: string };

async function listen(t: TestContext, handler: http.RequestListener): Promise<{ url: string; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, port };
}

const healthOk = (res: http.ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end('{"ok":true}');
};

/** A preview-like web server: an unknown path answers 200 with the HTML shell. */
function webHandler(web: FakeWeb): http.RequestListener {
  return (req, res) => {
    if (req.url === '/assets/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(web.js);
      return;
    }
    if (req.url === '/health' || req.url === '/api/health') return healthOk(res);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><script type="module" crossorigin src="${web.script}"></script></head><body></body></html>`);
  };
}

/** A split TokenMart-like target: API and web on two ports. */
async function fakeTarget(t: TestContext, apiInBundle?: string) {
  const api = await listen(t, (_req, res) => healthOk(res));
  const state: FakeWeb = { js: `const api="${apiInBundle ?? api.url}";`, script: '/assets/app.js' };
  const web = await listen(t, webHandler(state));
  return { api, web, state };
}

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function targetEnv(target: { api: { url: string; port: number }; web: { url: string; port: number } }): Record<string, string> {
  return {
    API_URL: target.api.url,
    BE_PORT: String(target.api.port),
    WEB_URL: target.web.url,
    WEB_PORT: String(target.web.port),
  };
}

function useEnv(t: TestContext, env: Record<string, string>): void {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const preflight = (profile: TargetProfile, input: Partial<PreflightInput>) =>
  runPreflight({ profile, env: {}, log: () => {}, ...input });

const clearledger = (): TargetProfile => loadTargetProfile(path.join(ROOT, 'demo-app', 'qa-project.yaml'));

// ---------------------------------------------------------------- bundle identity

test('the dist on disk and the served build hash the same; a changed script changes it', async (t) => {
  const dist = tempDir(t, 'preflight-dist-');
  fs.mkdirSync(path.join(dist, 'assets'));
  const web: FakeWeb = { js: 'const api="http://127.0.0.1:4010";', script: '/assets/app.js' };
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), web.js);
  const server = await listen(t, webHandler(web));
  const index = await (await fetch(`${server.url}/`)).text();
  fs.writeFileSync(path.join(dist, 'index.html'), index);

  const disk = readDistBundle(dist);
  const served = await fetchServedBundle(server.url);
  assert.equal(disk.ok, true, disk.error);
  assert.equal(served.ok, true, served.error);
  assert.match(served.bundleHash!, /^[0-9a-f]{64}$/);
  assert.equal(served.bundleHash, disk.bundleHash);
  assert.deepEqual(served.origins, ['http://127.0.0.1:4010']);
  assert.deepEqual(disk.origins, served.origins);

  web.js += '\n// rebuilt';
  assert.notEqual((await fetchServedBundle(server.url)).bundleHash, disk.bundleHash);
});

test('checkBundleApi: embedded-origin needs the expected API, same-origin refuses a foreign one', () => {
  const api = 'http://127.0.0.1:4010';
  assert.equal(checkBundleApi([api], `${api}/`, 'embedded-origin').status, 'ok');
  assert.equal(checkBundleApi([FOREIGN_API], api, 'embedded-origin').status, 'mismatch');
  assert.equal(checkBundleApi([api, FOREIGN_API], api, 'embedded-origin').status, 'mismatch');
  assert.equal(checkBundleApi([], api, 'embedded-origin').status, 'unknown');
  assert.equal(checkBundleApi([], api, 'same-origin').status, 'ok');
  assert.equal(checkBundleApi([api], api, 'same-origin').status, 'ok');
  assert.deepEqual(checkBundleApi([FOREIGN_API], api, 'same-origin'), {
    status: 'mismatch',
    expected: api,
    found: [FOREIGN_API],
  });
});

// ---------------------------------------------------------------- pre-flight

test('embedded-origin target passes, records the bundle hash, and a later change is drift', async (t) => {
  const target = await fakeTarget(t);
  const result = await preflight(loadBuiltinTokenMartProfile(), { apiUrl: target.api.url, webUrl: target.web.url });
  assert.equal(result.status, 'passed', result.error?.message);
  assert.equal(result.mode, 'embedded-origin');
  assert.equal(result.api_url, target.api.url);
  assert.equal(result.bundle_hash, (await fetchServedBundle(target.web.url)).bundleHash);
  assert.equal(await checkBundleDrift(result.bundle_hash!, target.web.url), null);

  target.state.js += '\n// rebuilt by another stack';
  const drift = await checkBundleDrift(result.bundle_hash!, target.web.url, { stage: 'execution' });
  assert.equal(drift?.code, 'bundle_drift');
  assert.equal(drift?.expected, result.bundle_hash);
  assert.notEqual(drift?.found, result.bundle_hash);
});

test('a script URL answered with HTTP 200 HTML is refused', async (t) => {
  const target = await fakeTarget(t);
  target.state.script = '/assets/missing.js';
  const result = await preflight(loadBuiltinTokenMartProfile(), { apiUrl: target.api.url, webUrl: target.web.url });
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'preflight_failed');
  assert.match(result.error!.message, /missing\.js is missing or invalid: HTTP 200 with content-type "text\/html/);
  assert.equal(result.bundle_hash, null);
});

test('a bundle that names no API origin is refused', async (t) => {
  const target = await fakeTarget(t);
  target.state.js = 'const api=window.location.origin;';
  const result = await preflight(loadBuiltinTokenMartProfile(), { apiUrl: target.api.url, webUrl: target.web.url });
  assert.equal(result.error?.code, 'bundle_unknown');
  assert.equal(result.error?.expected, target.api.url);
  assert.equal(result.error?.found, 'none');
});

test('a dead API, a failing probe and a runner/URL port split are refused', async (t) => {
  const target = await fakeTarget(t);
  const dead = await preflight(loadBuiltinTokenMartProfile(), { apiUrl: 'http://127.0.0.1:1', webUrl: target.web.url });
  assert.equal(dead.error?.code, 'preflight_failed');
  assert.match(dead.error!.message, /health:api/);

  const probed = await preflight(loadBuiltinTokenMartProfile(), {
    apiUrl: target.api.url,
    webUrl: target.web.url,
    probeFn: async () => ({ ok: false, detail: 'blocked by CORS' }),
  });
  assert.match(probed.error!.message, /browser-api check failed: blocked by CORS/);

  const split = await preflight(loadBuiltinTokenMartProfile(), {
    env: { API_URL: target.api.url, WEB_URL: target.web.url, WEB_PORT: String(target.web.port) },
  });
  assert.match(split.error!.message, /API_URL uses port \d+ but the runner uses BE_PORT=4010/);
});

test('a web-disabled profile skips the bundle and browser checks explicitly and passes', async (t) => {
  const api = await listen(t, (_req, res) => healthOk(res));
  const profile = structuredClone(loadBuiltinTokenMartProfile()) as TargetProfile;
  profile.surfaces.web.enabled = false;
  const logged: string[] = [];
  const result = await preflight(profile, { apiUrl: api.url, log: (message) => logged.push(message) });
  assert.equal(result.status, 'passed', result.error?.message);
  assert.equal(result.mode, 'web-disabled');
  assert.equal(result.web_url, null);
  assert.equal(result.bundle_hash, null);
  assert.deepEqual(
    result.checks.filter((check) => check.status === 'skipped').map((check) => check.name),
    ['bundle', 'browser-api'],
  );
  assert.ok(logged.some((line) => /bundle check skipped: web surface is disabled/.test(line)));
});

test('the real ClearLedger server passes as same-origin and records a bundle hash', async (t) => {
  const child = spawn(process.execPath, ['demo-app/server.ts'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  const url = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', (chunk) => {
      out += String(chunk);
      const match = out.match(/listening on (http:\/\/\S+)/);
      if (match) resolve(match[1]);
    });
    child.on('exit', (code) => reject(new Error(`demo server exited ${code}: ${out}`)));
  });
  const result = await preflight(clearledger(), { apiUrl: url, webUrl: url });
  assert.equal(result.status, 'passed', result.error?.message);
  assert.equal(result.mode, 'same-origin');
  assert.match(result.bundle_hash!, /^[0-9a-f]{64}$/);
});

test('a same-origin bundle that names a foreign loopback origin is refused', async (t) => {
  const server = await listen(t, webHandler({ js: `fetch("${FOREIGN_API}/api/expenses")`, script: '/assets/app.js' }));
  const result = await preflight(clearledger(), { apiUrl: server.url, webUrl: server.url });
  assert.equal(result.mode, 'same-origin');
  assert.equal(result.error?.code, 'bundle_mismatch');
  assert.equal(result.error?.found, FOREIGN_API);
});

test('health_path is optional and must be a plain path', () => {
  assert.equal(loadBuiltinTokenMartProfile().surfaces.api.health_path, undefined);
  assert.equal(clearledger().surfaces.api.health_path, '/api/health');
  for (const bad of ['health', '//other.example/health', '/a b', '/x#y', 7]) {
    const profile = structuredClone(clearledger()) as unknown as { surfaces: { api: { health_path: unknown } } };
    profile.surfaces.api.health_path = bad;
    const validation = validateTargetProfile(profile);
    assert.ok('errors' in validation && validation.errors.some((error) => error.includes('health_path')), String(bad));
  }
});

// ---------------------------------------------------------------- run / resume

test('a bundle built against 64136 fails run and resume with infra_error and 0 adapter calls', async (t) => {
  const target = await fakeTarget(t, FOREIGN_API);
  const root = tempDir(t, 'preflight-run-');
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  useEnv(t, targetEnv(target));
  let calls = 0;
  const fake = new FakeAdapter(() => {
    calls += 1;
    throw new Error('no model may run');
  });
  const adapters: AdapterRegistry = { opencode: fake, fake };

  await assert.rejects(
    () => runPipeline({ workspaceDir: ws, adapters, autoAcceptStrategy: true }),
    (error: unknown) => {
      assert.ok(isInfraError(error));
      assert.equal(error.code, 'bundle_mismatch');
      assert.equal(error.record.expected, target.api.url);
      assert.equal(error.record.found, FOREIGN_API);
      return true;
    },
  );
  for (const command of ['run', 'resume']) {
    assert.equal(await main([command, '--workspace', ws], { createDefaultAdapters: () => adapters }), 3, command);
  }
  assert.equal(calls, 0);
  const lines = fs.readFileSync(path.join(controlDirFor(ws), 'preflight.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0]).error.code, 'bundle_mismatch');

  // The process exit code. No PATH, HOME or keys: no model could be reached.
  const home = tempDir(t, 'preflight-home-');
  for (const command of ['run', 'resume']) {
    const child = spawn(process.execPath, ['v2/cli.ts', command, '--workspace', ws], {
      cwd: ROOT,
      env: { PATH: home, HOME: home, TMPDIR: os.tmpdir(), ...targetEnv(target) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', (chunk) => (stderr += String(chunk)));
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 3, `${command}: ${stderr}`);
    assert.match(stderr, new RegExp(`expected: ${target.api.url}; found: ${FOREIGN_API}`));
  }
});

// ---------------------------------------------------------------- Stage 6 drift

const AUTHORING_CASE: TestCase = {
  id: 'authapi-001',
  title: 'Sign-in API works',
  type: 'api',
  suite: 'regression',
  group: 'sign-in',
  tickets: [],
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
};

function authoringAdapter(ws: string): FakeAdapter {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  const active = tracker.tickets
    .filter((ticket) => ticket.status !== 'done' && ticket.type !== 'chore' && ticket.type !== 'task')
    .map((ticket) => ticket.key);
  return new FakeAdapter((req: JobRequest): AdapterResult => {
    const ok = (parsed: unknown): AdapterResult => {
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return {
        status: 'ok',
        parsed,
        usage: { ...EMPTY_USAGE('fake'), costUsd: 0, turns: 1 },
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
      } as AdapterResult;
    };
    if (req.role.id === 'watcher') {
      const watchFile = path.join(ws, req.contextFiles[0]);
      const data = fs.existsSync(watchFile)
        ? JSON.parse(fs.readFileSync(watchFile, 'utf8')) as { tickets?: Array<{ key: string }>; changedTickets?: Array<{ key: string }> }
        : {};
      const keys = new Set([...(data.tickets ?? []), ...(data.changedTickets ?? [])].map((entry) => entry.key));
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-16',
        tickets: [...keys].map((key) => ({ key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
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
          inputs: ['PRD §1.1', ...active.slice(0, 1)],
          test_types: ['regression'],
          why: 'Core entry path',
        }],
        excluded: active.slice(1).map((key) => ({ input: key, why: 'deferred in test' })),
      });
    }
    if (req.role.id === 'analyst') {
      return ok({
        area: 'auth',
        rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid sign-in', expected: 'signed in' }],
        cases: [AUTHORING_CASE],
        clarifications: [],
      });
    }
    if (req.role.id === 'automation-api') {
      const rel = `e2e/web/${AUTHORING_CASE.id}-auto.spec.ts`;
      fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
      fs.writeFileSync(path.join(ws, rel), [
        `// case: ${AUTHORING_CASE.id}`,
        '// tickets: [none]',
        `// name: ${AUTHORING_CASE.id}-api`,
        '// tags: [regression]',
        "import { test, expect } from '@playwright/test';",
        `test('${AUTHORING_CASE.id}', async () => {`,
        '  const res = { status: 200 };',
        "  expect(res.status, 'authapi-001.1.a').toBe(200);",
        '});',
        '',
      ].join('\n'));
      return ok({
        kind: 'api',
        area: req.area,
        specs: [{ case_id: AUTHORING_CASE.id, spec_path: rel, state: 'verified', run_id: 'run-1', evidence: 'passed live', checked_rules: ['R1'] }],
      });
    }
    if (req.role.id === 'auditor') {
      return ok({
        auditor_model: req.model,
        verdict: 'agree',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
        disagreements: [],
        summary: 'clean',
      });
    }
    throw new Error(`unexpected role in the pre-flight test: ${req.role.id}`);
  });
}

test('Stage 6 records the bundle, reuses it while unchanged, and throws bundle_drift before the summary', async (t) => {
  const target = await fakeTarget(t);
  const root = tempDir(t, 'preflight-stage6-');
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  useEnv(t, targetEnv(target));
  const fake = authoringAdapter(ws);
  const base: EngineOptions = {
    workspaceDir: ws,
    adapters: { opencode: fake, fake },
    concurrency: 1,
    autoAcceptStrategy: true,
  };
  const authored = await runPipeline({ ...base, loop: 'authoring', preflight: false });
  assert.equal(authored.status, 'completed', authored.message);

  let suiteRuns = 0;
  let during = (): void => {};
  const execute = () => runPipeline({
    ...base,
    onlyStage: 'execution',
    preflight: runPreflight,
    flagsProvider: () => ({}),
    suiteExecutor: async () => {
      suiteRuns += 1;
      during();
      return [{ caseId: AUTHORING_CASE.id, ok: true }];
    },
  });
  const first = await execute();
  assert.equal(first.status, 'completed', first.message);
  const summary = first.state.executionSummary!;
  assert.equal(summary.preflight, 'passed');
  assert.equal(summary.api_url, target.api.url);
  assert.equal(summary.bundle_hash, (await fetchServedBundle(target.web.url)).bundleHash);
  assert.equal((await execute()).state.executionSummary!.executionId, summary.executionId);
  assert.equal(suiteRuns, 1, 'an unchanged bundle reuses the execution');

  // A new build is a new application: the suite runs again, and the bundle
  // changing while it runs voids that run.
  target.state.js += '\n// new build';
  during = () => {
    target.state.js += '\n// repointed during the suite';
  };
  await assert.rejects(execute, (error: unknown) => isInfraError(error) && error.code === 'bundle_drift');
  assert.equal(suiteRuns, 2);
  const state = JSON.parse(fs.readFileSync(path.join(controlDirFor(ws), 'state.json'), 'utf8'));
  assert.equal(state.executionSummary.executionId, summary.executionId, 'no summary was written for the drifted run');
  assert.match(state.pausedReason, /served web bundle changed/);
  const last = fs.readFileSync(path.join(controlDirFor(ws), 'preflight.jsonl'), 'utf8').trim().split('\n').at(-1)!;
  assert.equal(JSON.parse(last).error.code, 'bundle_drift');
});

// ---------------------------------------------------------------- kill matrix

function killWorkspace(t: TestContext): { ws: string; evalDir: string } {
  const ws = tempDir(t, 'preflight-kill-');
  fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'cart-001.spec.ts'), '// case: cart-001\n// tickets: [none]\n// name: cart\n// tags: [regression]\n');
  const evalDir = path.join(ws, 'work', 'eval');
  fs.mkdirSync(evalDir, { recursive: true });
  fs.writeFileSync(path.join(evalDir, 'kill-matrix.json'), '{"kill_rate":1,"rows":[]}\n');
  return { ws, evalDir };
}

function fakeFlags(initial: Record<string, boolean>) {
  const state = { ...initial };
  let reads = 0;
  const controller: FlagController = {
    getFlags: () => {
      reads += 1;
      return { ...state };
    },
    setFlags: (on, off) => {
      for (const id of off) state[id] = false;
      for (const id of on) state[id] = true;
    },
  };
  return { state, controller, reads: () => reads };
}

const REGISTRY = [{ id: 'WEB-bug', kind: 'bug', surface: 'web', summary: 'bug' }];

function assertInvalid(evalDir: string, code: string): void {
  const invalid = JSON.parse(fs.readFileSync(path.join(evalDir, 'kill-matrix.invalid.json'), 'utf8'));
  assert.equal(invalid.infra_error.code, code);
  assert.equal('kill_rate' in invalid, false);
  assert.equal('killed_bugs' in invalid, false);
  assert.equal(fs.existsSync(path.join(evalDir, 'kill-matrix.json')), false);
}

test('kill matrix: a failed pre-flight writes only the invalid record and reads no flags', async (t) => {
  const target = await fakeTarget(t, FOREIGN_API);
  const { ws, evalDir } = killWorkspace(t);
  const flags = fakeFlags({ 'WEB-bug': true });
  await assert.rejects(
    () => runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      registry: REGISTRY,
      flagController: flags.controller,
      apiUrl: target.api.url,
      webUrl: target.web.url,
      preflight: runPreflight,
      caseRunner: async (caseId) => ({ caseId, ok: true }),
    }),
    InfraError,
  );
  assertInvalid(evalDir, 'bundle_mismatch');
  assert.equal(flags.reads(), 0);
});

test('kill matrix: drift voids the run and restores the flags', async (t) => {
  const target = await fakeTarget(t);
  const { ws, evalDir } = killWorkspace(t);
  const flags = fakeFlags({ 'WEB-bug': false });
  await assert.rejects(
    () => runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      repeatClean: 1,
      registry: REGISTRY,
      flagController: flags.controller,
      apiUrl: target.api.url,
      webUrl: target.web.url,
      preflight: runPreflight,
      caseRunner: async (caseId) => {
        if (flags.state['WEB-bug']) target.state.js += '\n// repointed';
        return { caseId, ok: !flags.state['WEB-bug'] };
      },
    }),
    (error: unknown) => isInfraError(error) && error.code === 'bundle_drift' && error.record.bug_id === 'WEB-bug',
  );
  assertInvalid(evalDir, 'bundle_drift');
  assert.deepEqual(flags.state, { 'WEB-bug': false });
});

test('kill matrix: an infraError from the case runner is not a kill', async (t) => {
  const { ws, evalDir } = killWorkspace(t);
  const flags = fakeFlags({ 'WEB-bug': false });
  await assert.rejects(
    () => runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      repeatClean: 1,
      registry: REGISTRY,
      flagController: flags.controller,
      caseRunner: async (caseId) => flags.state['WEB-bug']
        ? { caseId, ok: false, error: 'boom', infraError: { code: 'driver', message: 'playwright driver failed' } }
        : { caseId, ok: true },
    }),
    (error: unknown) => isInfraError(error) && error.code === 'driver' && error.record.case_id === 'cart-001',
  );
  assertInvalid(evalDir, 'driver');
  assert.deepEqual(flags.state, { 'WEB-bug': false });
});

// ---------------------------------------------------------------- failures around a test

// A stand-in runner CLI: it runs in the real runner jail and appends the record
// the live bench runner would write. `WEB-bug` is on when the flag file says so.
function benchWorkspace(t: TestContext, broken: Record<string, unknown>) {
  const { ws, evalDir } = killWorkspace(t);
  const flagFile = path.join(ws, 'bug-on.json');
  fs.writeFileSync(flagFile, 'false');
  fs.mkdirSync(path.join(ws, 'runner', 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'runner', 'src', 'cli.ts'), [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `const on = JSON.parse(fs.readFileSync(${JSON.stringify(flagFile)}, 'utf8'));`,
    `const record = on ? ${JSON.stringify({ caseId: 'cart-001', ok: false, ...broken })} : { caseId: 'cart-001', ok: true };`,
    "fs.appendFileSync(path.join(process.env.MOCK_RESULTS_DIR, 'runs.jsonl'), JSON.stringify(record) + '\\n');",
    "console.log(on ? 'FAIL  cart-001' : 'PASS  cart-001');",
    '',
  ].join('\n'));
  let on = false;
  const flags: FlagController = {
    getFlags: () => ({ 'WEB-bug': on }),
    setFlags: (enable) => {
      on = enable.includes('WEB-bug');
      fs.writeFileSync(flagFile, JSON.stringify(on));
    },
  };
  return { ws, evalDir, flags };
}

const benchKillMatrix = (ws: string, flags: FlagController) =>
  runKillMatrix({ workspaceDir: ws, surfaces: ['web'], repeatClean: 1, registry: REGISTRY, flagController: flags, preflight: false });

for (const [name, broken, code] of [
  ['a driver failure', { failureClass: 'driver', error: 'playwright driver failed: npx playwright test exited with 1' }, 'driver'],
  ['no test results', { failureClass: 'test', error: 'playwright reported no test results for this spec' }, 'driver'],
  ['an unreachable service', { failureClass: 'env', error: 'page.goto: net::ERR_CONNECTION_REFUSED' }, 'server_crash'],
  ['a failed reset', { failureClass: 'test', error: 'backend unreachable at x (ECONNREFUSED)' }, 'server_crash'],
  ['the 180 s kill', { failureClass: 'driver', error: 'playwright driver failed: exited with null', durationMs: 180_012 }, 'run_timeout'],
  ['the 180 s kill with a report', { failureClass: 'test', error: 'interrupted', durationMs: 180_500 }, 'run_timeout'],
] as const) {
  test(`kill matrix: ${name} in the bench runner is infra_error ${code}, never a kill`, async (t) => {
    const { ws, evalDir, flags } = benchWorkspace(t, broken);
    await assert.rejects(
      () => benchKillMatrix(ws, flags),
      (error: unknown) => isInfraError(error) && error.code === code && error.record.bug_id === 'WEB-bug',
    );
    assertInvalid(evalDir, code);
  });
}

test('kill matrix: a failed assertion that says "Timed out" is still a kill', async (t) => {
  const { ws, flags } = benchWorkspace(t, {
    failureClass: 'app',
    error: 'Timed out 5000ms waiting for expect(locator).toHaveText(expected)\nExpected: "1"\nReceived: "0"',
    durationMs: 6000,
  });
  const report = await benchKillMatrix(ws, flags);
  assert.equal(report.killed_bugs, 1);
});

test('broker runner: a spec_run without a record for a missing flow stays a driver failure', async (t) => {
  const { ws } = killWorkspace(t);
  const runner = new BrokerCaseRunner(ws);
  t.after(() => runner.close());
  assert.equal((await runner.run('missing-001')).infraError?.code, 'driver');
});

test('kill matrix: InfraError survives a failing flag restore and records it', async (t) => {
  const { ws, evalDir } = killWorkspace(t);
  let broken = false;
  await assert.rejects(
    () => runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      repeatClean: 1,
      registry: REGISTRY,
      flagController: {
        getFlags: () => ({ 'WEB-bug': false }),
        setFlags: () => {
          if (broken) throw new Error('restore refused');
        },
      },
      caseRunner: async (caseId) => {
        broken = true;
        return { caseId, ok: false, infraError: { code: 'server_crash', message: 'backend died' } };
      },
    }),
    (error: unknown) => {
      assert.ok(isInfraError(error));
      assert.equal(error.code, 'server_crash');
      assert.deepEqual(error.record.details?.restore_errors, ['restore refused']);
      assert.match(error.message, /could not restore.*restore refused.*run failed first: backend died/);
      assert.ok(error.cause instanceof AggregateError);
      return true;
    },
  );
  assertInvalid(evalDir, 'server_crash');
});

test('kill matrix: an unreachable flag API is server_crash and writes the invalid record', async (t) => {
  const { ws, evalDir } = killWorkspace(t);
  await assert.rejects(
    () => runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      registry: REGISTRY,
      apiUrl: 'http://127.0.0.1:1',
      preflight: false,
      caseRunner: async (caseId) => ({ caseId, ok: true }),
    }),
    (error: unknown) => isInfraError(error) && error.code === 'server_crash',
  );
  assertInvalid(evalDir, 'server_crash');
});

test('kill matrix: a backend that dies during the last bug voids the run', async (t) => {
  let alive = true;
  const api = await listen(t, (_req, res) => {
    if (alive) return healthOk(res);
    res.writeHead(503);
    res.end();
  });
  const state: FakeWeb = { js: `const api="${api.url}";`, script: '/assets/app.js' };
  const web = await listen(t, webHandler(state));
  const { ws, evalDir } = killWorkspace(t);
  const flags = fakeFlags({ 'WEB-bug': false });
  await assert.rejects(
    () => runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      repeatClean: 1,
      registry: REGISTRY,
      flagController: flags.controller,
      apiUrl: api.url,
      webUrl: web.url,
      preflight: runPreflight,
      caseRunner: async (caseId) => {
        if (flags.state['WEB-bug']) alive = false;
        return { caseId, ok: !flags.state['WEB-bug'] };
      },
    }),
    (error: unknown) => isInfraError(error) && error.code === 'server_crash' && error.record.bug_id === 'WEB-bug',
  );
  assertInvalid(evalDir, 'server_crash');
});

test('kill matrix hands pre-flight only the URLs the caller gave', async (t) => {
  const { ws } = killWorkspace(t);
  const seen: PreflightInput[] = [];
  const flags = fakeFlags({ 'WEB-bug': false });
  await runKillMatrix({
    workspaceDir: ws,
    surfaces: ['web'],
    repeatClean: 1,
    registry: REGISTRY,
    flagController: flags.controller,
    preflight: async (input) => {
      seen.push(input);
      return skippedPreflight('test');
    },
    caseRunner: async (caseId) => ({ caseId, ok: true }),
  });
  assert.equal('apiUrl' in seen[0], false);
  assert.equal('webUrl' in seen[0], false);
});

test('reruns keep the infraError of a record and of a thrown InfraError', async () => {
  const failing: RunRecord[] = [{ caseId: 'a-001', ok: false }, { caseId: 'b-001', ok: false }];
  const record = { code: 'driver' as const, message: 'driver failed' };
  const attempts = await rerunFailingCases(os.tmpdir(), failing, {
    maxReruns: 1,
    executor: async (_dir, caseId) => {
      if (caseId === 'b-001') throw new InfraError({ code: 'broker', message: 'broker down' });
      return { caseId, ok: false, infraError: record };
    },
  });
  assert.deepEqual(attempts['a-001'][0].infraError, record);
  assert.equal(attempts['b-001'][0].infraError?.code, 'broker');
});

test('INFRA_ERROR_CODES and isInfraErrorRecord validate a record read from disk', () => {
  assert.ok(INFRA_ERROR_CODES.includes('server_crash'));
  assert.equal(new Set(INFRA_ERROR_CODES).size, INFRA_ERROR_CODES.length);
  for (const code of INFRA_ERROR_CODES) assert.equal(isInfraErrorRecord({ code, message: 'x' }), true, code);
  for (const bad of [null, undefined, 'driver', [], {}, { code: 'driver' }, { code: 'driver', message: ' ' }, { code: 'app', message: 'x' }, { code: 'driver', message: 7 }]) {
    assert.equal(isInfraErrorRecord(bad), false, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- Stage 6 and offline ranges

for (const [name, initial, rerun, code] of [
  ['the initial suite', { ok: false, infraError: { code: 'driver' as const, message: 'driver failed' } }, { ok: true }, 'driver'],
  ['a rerun', { ok: false, error: 'boom' }, { ok: false, infraError: { code: 'server_crash' as const, message: 'api died' } }, 'server_crash'],
] as const) {
  test(`Stage 6: an infraError from ${name} throws before any triage, repair or audit call`, async (t) => {
    const ws = path.join(tempDir(t, 'preflight-infra6-'), 'ws');
    initWorkspace('baseline-clean', ws);
    const fake = authoringAdapter(ws);
    const base: EngineOptions = { workspaceDir: ws, adapters: { opencode: fake, fake }, concurrency: 1, autoAcceptStrategy: true };
    const authored = await runPipeline({ ...base, loop: 'authoring', preflight: false });
    assert.equal(authored.status, 'completed', authored.message);
    let calls = 0;
    const counting = new FakeAdapter(() => {
      calls += 1;
      throw new Error('no model may run after an infrastructure failure');
    });
    await assert.rejects(
      () => runPipeline({
        ...base,
        adapters: { opencode: counting, fake: counting },
        fromStage: 'execution',
        preflight: false,
        flagsProvider: () => ({}),
        suiteExecutor: async () => [{ caseId: AUTHORING_CASE.id, ...initial }],
        caseRerunExecutor: async (_dir, caseId) => ({ caseId, ...rerun }),
      }),
      (error: unknown) => isInfraError(error) && error.code === code && error.record.stage === 'execution' && error.record.case_id === AUTHORING_CASE.id,
    );
    assert.equal(calls, 0);
    const control = controlDirFor(ws);
    const state = JSON.parse(fs.readFileSync(path.join(control, 'state.json'), 'utf8'));
    assert.equal(state.executionSummary, undefined);
    assert.ok(state.pausedReason);
    const last = fs.readFileSync(path.join(control, 'preflight.jsonl'), 'utf8').trim().split('\n').at(-1)!;
    assert.equal(JSON.parse(last).error.code, code);
  });
}

test('--only testability and --to testability pre-flight a stale bundle with 0 model calls', async (t) => {
  const target = await fakeTarget(t, FOREIGN_API);
  const ws = path.join(tempDir(t, 'preflight-testability-'), 'ws');
  initWorkspace('baseline-clean', ws);
  useEnv(t, targetEnv(target));
  let calls = 0;
  const fake = new FakeAdapter(() => {
    calls += 1;
    throw new Error('no model may run');
  });
  for (const range of [{ onlyStage: 'testability' }, { toStage: 'testability' }]) {
    await assert.rejects(
      () => runPipeline({ workspaceDir: ws, adapters: { opencode: fake, fake }, autoAcceptStrategy: true, ...range }),
      (error: unknown) => isInfraError(error) && error.code === 'bundle_mismatch',
    );
  }
  assert.equal(calls, 0);
});

test('verify, audit..verify and triage..verify run offline after a live-flag execution', async (t) => {
  const ws = path.join(tempDir(t, 'preflight-offline-'), 'ws');
  initWorkspace('baseline-clean', ws);
  // Nothing listens on these ports: no server is running.
  useEnv(t, { API_URL: 'http://127.0.0.1:1', BE_PORT: '1', WEB_URL: 'http://127.0.0.1:2', WEB_PORT: '2' });
  const fake = authoringAdapter(ws);
  const base: EngineOptions = { workspaceDir: ws, adapters: { opencode: fake, fake }, concurrency: 1, autoAcceptStrategy: true };
  assert.equal((await runPipeline({ ...base, loop: 'authoring', preflight: false })).status, 'completed');
  const executed = await runPipeline({
    ...base,
    fromStage: 'execution',
    preflight: false,
    flagsProvider: () => ({ 'WEB-bug': false }),
    suiteExecutor: async () => [{ caseId: AUTHORING_CASE.id, ok: true }],
  });
  assert.equal(executed.status, 'completed', executed.message);
  for (const range of [{ onlyStage: 'verify' }, { fromStage: 'audit', toStage: 'verify' }, { fromStage: 'triage', toStage: 'verify' }]) {
    const outcome = await runPipeline({ ...base, ...range });
    assert.equal(outcome.status, 'completed', `${JSON.stringify(range)}: ${outcome.message}`);
    assert.equal(outcome.state.preflight?.status, 'skipped');
  }
  // A backend that answers with other flags is still compared.
  const api = await listen(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"flags":{"WEB-bug":true}}');
  });
  process.env.API_URL = api.url;
  const changed = await runPipeline({ ...base, onlyStage: 'verify' });
  assert.equal(changed.status, 'failed');
  assert.match(changed.message!, /flags changed/);
});

// ---------------------------------------------------------------- web-only and CORS

test('a web-only profile passes pre-flight and still refuses a foreign loopback origin', async (t) => {
  const state: FakeWeb = { js: 'fetch("/api/expenses")', script: '/assets/app.js' };
  const web = await listen(t, webHandler(state));
  const profile = structuredClone(loadBuiltinTokenMartProfile()) as TargetProfile;
  profile.surfaces.api.enabled = false;
  const result = await preflight(profile, { webUrl: web.url });
  assert.equal(result.status, 'passed', result.error?.message);
  assert.equal(result.mode, 'same-origin');
  assert.equal(result.api_url, null);
  assert.match(result.bundle_hash!, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    result.checks.filter((check) => check.status === 'skipped').map((check) => check.name),
    ['health:api', 'browser-api'],
  );

  state.js = `fetch("${web.url}/api"); fetch("${FOREIGN_API}/api")`;
  const foreign = await preflight(profile, { webUrl: web.url });
  assert.equal(foreign.error?.code, 'bundle_mismatch');
  assert.equal(foreign.error?.expected, web.url);
});

test('an embedded-origin API must name the web origin in Access-Control-Allow-Origin', async (t) => {
  let allow: string | null = null;
  const api = await listen(t, (_req, res) => {
    res.writeHead(200, allow === null ? {} : { 'access-control-allow-origin': allow });
    res.end('{}');
  });
  const web = await listen(t, webHandler({ js: `const api="${api.url}";`, script: '/assets/app.js' }));
  const check = () => preflight(loadBuiltinTokenMartProfile(), { apiUrl: api.url, webUrl: web.url });
  assert.match((await check()).error!.message, /sends no Access-Control-Allow-Origin/);
  allow = FOREIGN_API;
  assert.match((await check()).error!.message, /allows origin/);
  for (const ok of ['*', web.url, web.url.toUpperCase()]) {
    allow = ok;
    assert.equal((await check()).status, 'passed', ok);
  }
});

test('executeLiveWebSuite attaches infraError to first-pass bench records', async (t) => {
  const { ws, flags } = benchWorkspace(t, {
    failureClass: 'env',
    error: 'page.goto: net::ERR_CONNECTION_REFUSED',
  });
  await flags.setFlags(['WEB-bug'], []);
  const records = await executeLiveWebSuite(ws, { controlDir: controlDirFor(ws), suite: 'regression' });
  assert.equal(records.length, 1);
  assert.equal(records[0]!.ok, false);
  assert.equal(records[0]!.infraError?.code, 'server_crash');
});

test('reopenRepairTransition preserves preflight bundle_hash and liveFlags for offline verify', async (t) => {
  const ws = path.join(tempDir(t, 'preflight-repair-preserve-'), 'ws');
  initWorkspace('baseline-clean', ws);
  const control = controlDirFor(ws);
  useEnv(t, { API_URL: 'http://127.0.0.1:1', BE_PORT: '1', WEB_URL: 'http://127.0.0.1:2', WEB_PORT: '2' });
  const fake = authoringAdapter(ws);
  const base: EngineOptions = { workspaceDir: ws, adapters: { opencode: fake, fake }, concurrency: 1, autoAcceptStrategy: true };
  assert.equal((await runPipeline({ ...base, loop: 'authoring', preflight: false })).status, 'completed');
  const target = await fakeTarget(t);
  useEnv(t, targetEnv(target));
  const executed = await runPipeline({
    ...base,
    fromStage: 'execution',
    preflight: (input) => runPreflight(input),
    flagsProvider: () => ({ 'WEB-bug': false }),
    suiteExecutor: async () => [{ caseId: AUTHORING_CASE.id, ok: true }],
  });
  assert.equal(executed.status, 'completed', executed.message);
  const before = loadRunState(control);
  assert.ok(before.executionSummary?.bundle_hash);
  reopenRepairTransition(ws, before, {
    caseId: AUTHORING_CASE.id,
    area: 'cart',
    executionId: 'exec-after-repair',
    result: { caseId: AUTHORING_CASE.id, ok: true },
  });
  saveRunState(control, before);
  assert.equal(before.executionSummary?.bundle_hash, executed.state.executionSummary?.bundle_hash);
  assert.deepEqual(before.executionSummary?.liveFlags, { 'WEB-bug': false });
  assert.equal(before.executionSummary?.api_url, executed.state.executionSummary?.api_url);
  assert.equal(before.executionSummary?.preflight, 'passed');

  // Offline triage..verify (ports closed) must still pass without false app-build or flags drift.
  useEnv(t, { API_URL: 'http://127.0.0.1:1', BE_PORT: '1', WEB_URL: 'http://127.0.0.1:2', WEB_PORT: '2' });
  const resumed = await runPipeline({ ...base, fromStage: 'triage', toStage: 'verify' });
  assert.equal(resumed.status, 'completed', resumed.message);
});

test('repair trial, kill-guard and approval propagate InfraError and roll back spec edits', async (t) => {
  const ws = path.join(tempDir(t, 'preflight-repair-infra-'), 'ws');
  initWorkspace('baseline-clean', ws);
  const control = controlDirFor(ws);
  const specRel = 'e2e/web/cart-001.spec.ts';
  const originalSpec = [
    '// case: cart-001',
    '// tickets: [none]',
    '// name: cart check',
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    "test('cart-001', async ({ page }) => {",
    "  await page.getByTestId('old-btn').click();",
    "  await expect(page.getByTestId('total'), 'cart-001.1.a').toBeVisible();",
    '});',
    '',
  ].join('\n');
  fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
  fs.writeFileSync(path.join(ws, specRel), originalSpec);
  fs.mkdirSync(path.join(ws, 'work', 'cases'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'work', 'cases', 'cart.json'),
    JSON.stringify({
      schema_version: 2,
      area: 'cart',
      cases: [{
        id: 'cart-001',
        title: 'cart check',
        type: 'web',
        steps: [{ kind: 'check', action: 'click', expected: 'total', sources: ['PRD P1'], ui_testids: ['new-btn', 'total'], items: [{ id: 'cart-001.1.a', kind: 'expectation', text: 'total is visible', sources: ['PRD P1'], expected_kind: 'boolean', expected_value: 'true' }] }],
      }],
    }),
  );
  const proposal = {
    patch_id: 'fix-cart-001',
    case_id: 'cart-001',
    triage_ref: 'cart-001',
    spec_file: specRel,
    kind: 'locator' as const,
    provenance: { type: 'test-defect' as const },
    edits: [{ line_start: 7, line_end: 7, before: "  await page.getByTestId('old-btn').click();", after: "  await page.getByTestId('new-btn').click();" }],
    item_ids_before: ['cart-001.1.a'],
    item_ids_after: ['cart-001.1.a'],
    rationale: 'Use the test id the design names.',
  };
  const ctx = {
    workspaceDir: ws,
    triage: {
      findings: [{
        case_id: 'cart-001',
        class: 'selector',
        confidence: 'settled',
        evidence_refs: ['work/evidence/cart-001.json'],
        env_check: 'payment=none',
        reason: 'The locator is not found.',
        repair: {
          surface: 'web',
          reason_code: 'locator-not-found',
          failing_locator: 'old-btn',
          item_ids: ['cart-001.1.a'],
          evidence: { error_context_ref: 'work/evidence/cart-001.json', aria_snapshot_ref: 'work/evidence/cart-001.aria-snapshot.md' },
        },
      }],
      drafts: [],
    },
    proposedThisRun: new Set<string>(),
    caseTestIds: ['new-btn', 'total'],
    appTestIds: { static: ['new-btn', 'total'], dynamic: [] },
    caseText: 'click the button and check total',
    expectedSpecFile: specRel,
    watch: { tickets: [], chat: [] },
  } as unknown as Parameters<typeof evaluateRepairProposal>[2];

  // 1. trialRunner returning infraError rethrows InfraError instead of stamping stopped-by-checks.
  await assert.rejects(
    () =>
      evaluateRepairProposal(ws, proposal as Parameters<typeof evaluateRepairProposal>[1], ctx, {
        trialRunner: async () => ({ ok: false, error: 'backend died', infraError: { code: 'server_crash', message: 'backend died' } }),
      }),
    (error: unknown) => isInfraError(error) && error.code === 'server_crash',
  );

  // 2. killGuard throwing InfraError rethrows InfraError instead of stamping lost-kill.
  fs.mkdirSync(path.join(ws, 'work', 'eval'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'work', 'eval', 'kill-matrix.json'),
    JSON.stringify({ rows: [{ bug_id: 'WEB-bug', surface: 'web', killed_by: ['cart-001'], flaky_excluded: [] }] }),
  );
  await assert.rejects(
    () =>
      evaluateRepairProposal(ws, proposal as Parameters<typeof evaluateRepairProposal>[1], ctx, {
        trialRunner: async () => ({ ok: true }),
        killGuard: async () => {
          throw new InfraError({ code: 'bundle_drift', message: 'bundle changed during kill guard' });
        },
      }),
    (error: unknown) => isInfraError(error) && error.code === 'bundle_drift',
  );

  // 3. approveRepairProposal rolls back the spec edit and writes no decision when executor returns infraError.
  const waitingProposal = await evaluateRepairProposal(ws, proposal as Parameters<typeof evaluateRepairProposal>[1], ctx, {
    trialRunner: async () => ({ ok: true }),
    killGuard: async () => true,
  });
  assert.equal(waitingProposal.decision, 'waiting-for-owner', JSON.stringify(waitingProposal.rejection_reasons));
  upsertDecision(control, {
    id: 'dec-repair-fix-cart-001',
    stage: 'findings',
    kind: 'repair-proposal',
    title: 'Repair cart-001',
    payload: waitingProposal,
  });
  await assert.rejects(
    () =>
      approveRepairProposal(ws, 'dec-repair-fix-cart-001', {
        executor: async () => ({ caseId: 'cart-001', ok: false, error: 'api dead', infraError: { code: 'server_crash', message: 'api dead' } }),
      }),
    (error: unknown) => isInfraError(error) && error.code === 'server_crash',
  );
  assert.equal(fs.readFileSync(path.join(ws, specRel), 'utf8'), originalSpec, 'spec edit must be rolled back on infraError');
  const inboxAfter = JSON.parse(fs.readFileSync(path.join(control, 'decisions.json'), 'utf8')) as { items: Array<{ status: string }> };
  assert.equal(inboxAfter.items[0]!.status, 'pending', 'inbox decision must stay pending on infraError');
});
