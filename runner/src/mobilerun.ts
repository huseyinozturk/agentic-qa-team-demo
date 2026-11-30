// `run --surface ios|android`: executes a suite or one Maestro flow against the
// TokenMart app. Recorded mode replays a recording file; live mode runs
// `maestro test` per flow with a unique e-mail. Either way it takes the run
// lock first and appends one JSON line per case to $MOCK_RESULTS_DIR/runs.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, RESULTS_DIR, appendRun, readJson, arg, BUILD_ID, type Flow, type RunRecord, type HostMetrics } from './lib.ts';
import { classify } from './classify.ts';
import { acquire, release } from './lock.ts';
import { loadMobileFlows, suiteMobileFlows } from './mobileflows.ts';

type Recording = {
  startedAt: string;
  platform: string;
  host?: HostMetrics;
  flows: Record<string, { ok: boolean; durationMs: number; error?: string }>;
};

const stamp = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

export async function runMobile(args: string[]): Promise<number> {
  const surface = (arg(args, 'surface') ?? 'ios') as 'ios' | 'android';
  const suite = arg(args, 'suite');
  const flowName = arg(args, 'flow');
  const mode = (arg(args, 'mode') ?? 'recorded') as 'recorded' | 'live';
  const role = arg(args, 'role') ?? 'runner';
  const platform = arg(args, 'platform') ?? surface; // the default platform is the surface name
  const env = arg(args, 'env') ?? 'local';
  const label = arg(args, 'label') ?? suite ?? 'adhoc';
  if (!suite && !flowName) {
    console.error('usage: run --surface ios|android --suite <name> | --flow <case-id> [--mode live|recorded] [--recording file] [--save-recording file]');
    return 2;
  }

  const flows: Flow[] = flowName ? loadMobileFlows().filter((f) => f.caseId === flowName) : suiteMobileFlows(suite!);
  if (!flows.length) {
    console.error(`no mobile flows found for ${flowName ?? suite}`);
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
    console.log(`environment: ${env}, platform: ${platform}, ${flows.length} flows`);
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
        const res = await runFlowLive(f, surface);
        ok = res.ok;
        error = res.error;
        durationMs = res.durationMs;
        saved.flows[f.caseId] = ok ? { ok, durationMs } : { ok, durationMs, error: error ?? undefined };
      }
      const failureClass = ok ? null : classify(error ?? '', {});
      const dir = path.join(RESULTS_DIR, 'artifacts', runId);
      fs.mkdirSync(dir, { recursive: true });
      const logPath = path.relative(ROOT, path.join(dir, 'maestro.log'));
      fs.writeFileSync(path.join(ROOT, logPath), `flow: ${f.file}\nresult: ${ok ? 'PASSED' : 'FAILED'}\n${error ? `error: ${error}\n` : ''}`);
      const record: RunRecord = {
        runId, batchId, startedAt, suite: label, caseId: f.caseId, flow: path.basename(f.file), platform,
        surface, build: BUILD_ID,
        ok, durationMs, failureClass, error, logPath, backendMode: f.backendMode, mode, env, host: rec?.host,
      };
      appendRun(record);
      if (!ok) failed++;
      const short = error ? `${error.split('\n')[0].slice(0, 160)}` : '';
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${f.caseId.padEnd(14)} ${(durationMs / 1000).toFixed(1).padStart(5)}s${ok ? '' : `  [${failureClass}] ${short}`}`);
    }

    // a live run can be turned into a recording for the recorded mode
    if (!rec && saveRecording) fs.writeFileSync(path.resolve(saveRecording), JSON.stringify(saved, null, 2) + '\n');

    console.log(`\nbatch ${batchId}: ${flows.length - failed} passed, ${failed} failed (${mode})`);
    return 0; // a failing flow is a result, not a runner error
  } finally {
    release(role);
  }
}

// One flow, one `maestro test` run with a unique e-mail.
async function runFlowLive(f: Flow, surface: 'ios' | 'android'): Promise<{ ok: boolean; error: string | null; durationMs: number }> {
  const be = process.env.BE_PORT ?? '4010';
  const payment = process.env.PAYMENT_PORT ?? '4021';
  // the iOS simulator reaches the host directly; the Android emulator as 10.0.2.2
  const apiUrl = surface === 'android' ? `http://10.0.2.2:${be}` : `http://127.0.0.1:${be}`;
  const paymentUrl = `http://127.0.0.1:${payment}`;
  const email = `mobile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const device = process.env[surface === 'ios' ? 'IOS_UDID' : 'ANDROID_SERIAL'];
  const t0 = Date.now();
  const res = spawnSync(
    'maestro',
    [
      'test',
      path.join(ROOT, f.file),
      '-e',
      `EMAIL=${email}`,
      '-e',
      `API_URL=${apiUrl}`,
      '-e',
      `PAYMENT_URL=${paymentUrl}`,
      '-e',
      `MAILBOX_URL=http://127.0.0.1:${be}/admin/mailbox`, // read by a script on this machine, not by the app
      ...(device ? ['--device', device] : []),
    ],
    { cwd: path.dirname(path.join(ROOT, f.file)), encoding: 'utf8', timeout: 600_000 },
  );
  const durationMs = Date.now() - t0;
  if (res.error) return { ok: false, error: `maestro driver did not start: ${res.error.message}`, durationMs };
  if (res.status === 0) return { ok: true, error: null, durationMs };
  const out = `${res.stdout}\n${res.stderr}`.split('\n').filter((l) => /fail|error|not found|assert/i.test(l));
  return { ok: false, error: (out[0] ?? 'maestro exited non-zero').trim(), durationMs };
}
