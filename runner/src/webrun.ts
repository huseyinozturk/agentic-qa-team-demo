// `run --surface web`: executes a suite or one web spec.
//   live      one `npx playwright test <spec> --reporter=json` per spec against a running stack
//   recorded  replays a recording file, like the Maestro recorded mode
// Either way it takes the run lock first (the browser and the devices share one
// machine) and appends one JSON line per case to $MOCK_RESULTS_DIR/runs.jsonl.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, RESULTS_DIR, appendRun, readJson, arg, BUILD_ID, type RunRecord, type HostMetrics } from './lib.ts';
import { classify } from './classify.ts';
import { acquire, release } from './lock.ts';
import { loadWebFlows, suiteWebFlows, webDir, type WebFlow } from './webflows.ts';

type Recording = {
  startedAt: string;
  platform: string;
  host?: HostMetrics;
  flows: Record<string, { ok: boolean; durationMs: number; error?: string }>;
};

const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

export async function runWeb(args: string[]): Promise<number> {
  const suite = arg(args, 'suite');
  const flowName = arg(args, 'flow');
  const mode = (arg(args, 'mode') ?? 'live') as 'recorded' | 'live';
  const role = arg(args, 'role') ?? 'runner';
  const platform = arg(args, 'platform') ?? 'web-chromium';
  const env = arg(args, 'env') ?? 'local';
  const label = arg(args, 'label') ?? suite ?? 'adhoc';
  if (!suite && !flowName) {
    console.error('usage: run --surface web --suite <name> | --flow <case-id> [--mode live|recorded] [--recording file] [--save-recording file]');
    return 2;
  }

  const flows: WebFlow[] = flowName ? loadWebFlows().filter((f) => f.caseId === flowName) : suiteWebFlows(suite!);
  if (!flows.length) {
    console.error(`no web specs found for ${flowName ?? suite}`);
    return 2;
  }

  const lock = acquire(role, process.pid);
  if (!lock.ok) {
    console.error(`REFUSED: ${lock.reason}\nOne device, one driver: wait or ask the lock owner.`);
    return 3;
  }

  try {
    let rec: Recording | null = null;
    if (mode === 'recorded') {
      const recFile = arg(args, 'recording');
      if (!recFile) {
        console.error('recorded mode needs --recording <file>');
        return 2;
      }
      rec = readJson<Recording>(path.resolve(recFile));
    }
    const saveRecording = arg(args, 'save-recording');
    const startedAt = rec?.startedAt ?? new Date().toISOString();
    const batchId = `${stamp(startedAt)}_${label}_${platform}`;
    console.log(`environment: ${env}, platform: ${platform}, ${flows.length} web specs`);
    const saved: Recording = { startedAt, platform, flows: {} };
    let failed = 0;

    for (const f of flows) {
      const runId = `${stamp(startedAt)}_${f.caseId}_${platform}`;
      let ok: boolean, durationMs: number, error: string | null = null;
      if (rec) {
        const r = rec.flows[f.caseId];
        if (!r) {
          console.error(`recording has no entry for ${f.caseId}`);
          return 2;
        }
        ({ ok, durationMs } = r);
        error = r.error ?? null;
      } else {
        const res = await runSpecLive(f);
        ok = res.ok;
        error = res.error;
        durationMs = res.durationMs;
        saved.flows[f.caseId] = ok ? { ok, durationMs } : { ok, durationMs, error: error ?? undefined };
      }
      const failureClass = ok ? null : classify(error ?? '', {});
      const dir = path.join(RESULTS_DIR, 'artifacts', runId);
      fs.mkdirSync(dir, { recursive: true });
      const logPath = path.relative(ROOT, path.join(dir, 'playwright.log'));
      fs.writeFileSync(path.join(ROOT, logPath), `spec: ${f.file}\nresult: ${ok ? 'PASSED' : 'FAILED'}\n${error ? `error: ${error}\n` : ''}`);
      const record: RunRecord = {
        runId, batchId, startedAt, suite: label, caseId: f.caseId, flow: path.basename(f.file), platform,
        surface: 'web', build: BUILD_ID,
        ok, durationMs, failureClass, error, logPath, backendMode: 'none', mode, env, host: rec?.host,
      };
      appendRun(record);
      if (!ok) failed++;
      const short = error ? `${error.split('\n')[0].slice(0, 160)}` : '';
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${f.caseId.padEnd(14)} ${(durationMs / 1000).toFixed(1).padStart(5)}s${ok ? '' : `  [${failureClass}] ${short}`}`);
    }

    // a live run can be turned into a recording for the recorded mode
    if (!rec && saveRecording) fs.writeFileSync(path.resolve(saveRecording), JSON.stringify(saved, null, 2) + '\n');

    console.log(`\nbatch ${batchId}: ${flows.length - failed} passed, ${failed} failed (${mode})`);
    return 0; // a failing spec is a result, not a runner error
  } finally {
    release(role);
  }
}

// One spec, one `npx playwright test` with the JSON reporter.
async function runSpecLive(f: WebFlow): Promise<{ ok: boolean; error: string | null; durationMs: number }> {
  const be = process.env.BE_PORT ?? '4010';
  const payment = process.env.PAYMENT_PORT ?? '4021';
  const sellers = process.env.SELLERS_PORT ?? '4022';
  const shipping = process.env.SHIPPING_PORT ?? '4023';
  const web = process.env.WEB_PORT ?? '5173';
  const outFile = path.join(os.tmpdir(), `pw-${f.caseId}-${Date.now()}.json`);
  const t0 = Date.now();
  const res = spawnSync(
    'npx',
    ['playwright', 'test', path.join(ROOT, f.file), '--config', path.join(webDir(), 'playwright.config.ts'), '--reporter=json'],
    { cwd: ROOT, encoding: 'utf8', timeout: 180_000, env: { ...process.env, WEB_URL: `http://127.0.0.1:${web}`, API_URL: `http://127.0.0.1:${be}`, PAYMENT_URL: `http://127.0.0.1:${payment}`, SELLERS_URL: `http://127.0.0.1:${sellers}`, SHIPPING_URL: `http://127.0.0.1:${shipping}`, PLAYWRIGHT_JSON_OUTPUT_NAME: outFile } },
  );
  const durationMs = Date.now() - t0;

  if (!fs.existsSync(outFile)) {
    const tail = ((res.stderr ?? '') + (res.stdout ?? '')).slice(-300).trim();
    return { ok: false, error: `playwright driver failed: ${stripAnsi(tail) || `npx playwright test exited with ${res.status}`}`, durationMs };
  }
  try {
    const j = JSON.parse(fs.readFileSync(outFile, 'utf8')) as {
      suites?: { specs?: { tests?: { results?: { status?: string; error?: { message?: string } }[] }[] }[]; suites?: unknown[] }[];
    };
    let count = 0;
    let allOk = true;
    let firstError: string | null = null;
    const walkSuites = (suites: typeof j.suites) => {
      for (const s of suites ?? []) {
        for (const spec of s?.specs ?? []) {
          for (const t of spec.tests ?? []) {
            const r = t.results?.[0];
            if (!r) continue;
            count += 1;
            if (r.status !== 'passed') {
              allOk = false;
              if (!firstError && r.error?.message) firstError = stripAnsi(String(r.error.message));
            }
          }
        }
        walkSuites(s?.suites as typeof j.suites);
      }
    };
    walkSuites(j.suites);
    fs.rmSync(outFile, { force: true });
    if (count === 0) return { ok: false, error: 'playwright reported no test results for this spec', durationMs };
    return { ok: allOk, error: allOk ? null : firstError ?? 'playwright exited non-zero', durationMs };
  } catch (e) {
    return { ok: false, error: `playwright driver failed: ${stripAnsi(String((e as Error).message))}`, durationMs };
  }
}
