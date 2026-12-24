// `perf-run --approval <id>` (real, Phase 4c of
// docs/adr/startup-onboarding-roadmap.md): run a checked load script with a few
// virtual users for a short time. `$0`: no model is called.
//
// Like the other perf commands this is a tool beside the pipeline: no surface, no
// role, and read by no gate. The numbers are observations of one small run. They
// prove no requirement, and they are no capacity test.
//
// Before k6 starts, everything must agree: the approval (approvals.ts), the bytes
// of the script, its check, the recording, the origin of each surface and the caps.
// One thing that does not ends the command, and nothing was sent.
//
// The caps are flags of k6, whose variables are removed (k6-runner.ts). Afterwards
// the numbers of k6 are compared with the caps again. A run counts as completed
// only when at least one journey ended, every answer was like the recorded one and
// every cap held; the exit code of k6 alone says none of this.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveActorEnv } from '../orchestrator/actor-env.ts';
import { ensureRegularDirectory, readOptionalRegularFileBytes } from '../orchestrator/safe-fs.ts';
import { startTargetProxy } from '../orchestrator/target-egress.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile } from '../profile.ts';
import { resolveVisualReportOutPath, writeVisualReportCopy } from '../visual-check.ts';
import { openPerfControl, resolveApproval, timeOf } from './approvals.ts';
import { findK6, runLoad, type LoadResult } from './k6-runner.ts';
import { callsPerIteration } from './read-script.ts';
import { RUNS_DIR, writePerfRun, type PerfRunFiles } from './store.ts';
import { describeOrigins, hostsOf, originsOf, resolveReplayTarget, sameOrigins, scriptEnv } from './target.ts';
import { K6_GRACE_S, PerfLoadError, type LoadCaps, type PerfApproval, type PerfLoadRun } from './types.ts';

const LOCK_FILE = `${RUNS_DIR}/.running`;
const RECLAIM_FILE = `${LOCK_FILE}.reclaim`;
/** k6 rounds times to the end of its last journey. */
const TIME_TOLERANCE_S = 5;

function fail(message: string): never {
  throw new PerfLoadError(message);
}

export type PerfRunOptions = {
  workspaceDir: string;
  approval: string;
  /** Each defaults to the cap of the approval and can only be lower. */
  vus?: number;
  durationS?: number;
  rps?: number;
  /** Both default to the addresses the journey was recorded on; the hosts must be the approved ones. */
  webUrl?: string;
  apiUrl?: string;
  allowRemoteTarget?: boolean;
  /** Also write the Markdown to this file, outside the repository, the workspace and its control folder. */
  out?: string;
  env?: NodeJS.ProcessEnv;
  /** Parent of the private folder of the run; defaults to the system's temporary folder. */
  tmpRoot?: string;
  now?: string;
};

export type PerfRunResult = { version: 1; observed_only: true; files: PerfRunFiles; run: PerfLoadRun };

/** The caps of this run: what was asked for, or what was approved. */
function resolveCaps(opts: PerfRunOptions, approval: PerfApproval): LoadCaps {
  const cap = (given: number | undefined, max: number, flag: string): number => {
    const value = given ?? max;
    if (!Number.isInteger(value) || value < 1) fail(`${flag} must be a whole number from 1`);
    return value <= max ? value : fail(`${flag} ${value} is more than approval ${approval.id} allows (${max}); nothing was sent`);
  };
  return {
    vus: cap(opts.vus, approval.max_vus, '--vus'),
    duration_s: cap(opts.durationS, approval.max_duration_s, '--duration-s'),
    rps: cap(opts.rps, approval.max_rps, '--rps'),
  };
}

// ---------------------------------------------------------------- one run at a time

function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Only this answer says so. The process of another user cannot be asked, and a number no process can have proves nothing.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Create a file with the number of this process, or return null when there is one
 * already. The result takes it away again, but only the very file that was created:
 * a person can have deleted it, and another run can have made its own since.
 */
function claim(file: string): (() => void) | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
  let created: fs.Stats;
  try {
    fs.writeFileSync(fd, `${process.pid}\n`);
    created = fs.fstatSync(fd);
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  return () => {
    const now = fs.lstatSync(file, { throwIfNoEntry: false });
    // Some file systems give the number of a deleted file to the next one; the time tells the two apart.
    if (now?.dev === created.dev && now.ino === created.ino && now.mtimeMs === created.mtimeMs) fs.rmSync(file, { force: true });
  };
}

/** Whose run the mark names: a process, `unknown` when it cannot be read as one, or null when there is no mark (any more). */
function ownerOfLock(controlDir: string): number | 'unknown' | null {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(controlDir, LOCK_FILE, { maxBytes: 64 });
  } catch {
    // Also when the other run ended, and took its mark away, while it was read.
    const now = fs.lstatSync(path.join(controlDir, LOCK_FILE), { throwIfNoEntry: false });
    if (now === undefined) return null;
    return now.isFile() ? 'unknown' : fail(`${LOCK_FILE} in the control folder is no regular file (refused)`);
  }
  if (bytes === null) return null;
  const [, pid] = /^([1-9]\d{0,9})\n?$/.exec(bytes.toString('latin1')) ?? [];
  return pid === undefined ? 'unknown' : Number(pid);
}

/**
 * Take away the mark of a run that was killed. Two runs can find it at the same
 * time, and the slower one must not take away the new mark of the faster one: only
 * one at a time does this, and it looks again whom the mark names.
 */
function reclaim(controlDir: string, dead: number): void {
  const done = claim(path.join(controlDir, RECLAIM_FILE))
    ?? fail(`another load run of this workspace is taking the place of one that was killed; try again, or delete ${RECLAIM_FILE} in the control folder when there is none`);
  try {
    if (ownerOfLock(controlDir) === dead && isDead(dead)) fs.unlinkSync(path.join(controlDir, LOCK_FILE));
  } finally {
    done();
  }
}

/** Two runs at once would add up to more load than one approval allows, so a workspace has one at a time. The result ends the turn. */
export function takeTurn(controlDir: string): () => void {
  ensureRegularDirectory(controlDir, RUNS_DIR);
  for (const attempt of [1, 2]) {
    const endTurn = claim(path.join(controlDir, LOCK_FILE));
    if (endTurn !== null) return endTurn;
    const owner = ownerOfLock(controlDir);
    if (attempt === 1 && owner === null) continue;
    if (attempt === 2 || typeof owner !== 'number' || !isDead(owner)) {
      fail(`another load run of this workspace is going on (process ${owner ?? 'unknown'}); wait for it, or delete ${LOCK_FILE} in the control folder when there is none`);
    }
    reclaim(controlDir, owner);
  }
  return fail(`${LOCK_FILE} cannot be created`);
}

// ---------------------------------------------------------------- the verdict

/** Why a finished run is no measurement of the journey; empty when it is one. */
export function problemsOf({ metrics, exitCode }: LoadResult, caps: LoadCaps): string[] {
  const { iterations, requests, checks, thresholds, max_vus: users, duration_s: duration } = metrics;
  const longest = caps.duration_s + K6_GRACE_S + TIME_TOLERANCE_S;
  // The first request does not wait, and the numbers are rounded.
  const most = Math.ceil(caps.rps * duration) + 2;
  return [
    ...(iterations < 1 ? ['no journey ran to its end, so nothing was measured; allow more time or more requests per second'] : []),
    ...(requests < 1 ? ['no request was sent'] : []),
    // The script checks every answer and the end of every journey, so a run without a passed check measured nothing.
    ...(checks === null || checks.passed < 1 ? ['no check passed, so no answer is known to be like the recorded one'] : []),
    ...(checks !== null && checks.failed > 0 ? [`${checks.failed} of ${checks.passed + checks.failed} checks failed: answers of another status class than recorded, or journeys that ended early`] : []),
    ...(thresholds === 'not_evaluated' || (thresholds === 'crossed' && !checks?.failed) ? [`the threshold "every check passes" was ${thresholds.replace('_', ' ')}`] : []),
    ...((exitCode === 0) !== (thresholds !== 'crossed') ? [`k6 exited with ${exitCode}, which does not fit its own threshold`] : []),
    ...(users > caps.vus ? [`CAP VIOLATED: ${users} virtual users, but ${caps.vus} were allowed`] : []),
    ...(duration > longest ? [`CAP VIOLATED: the run took ${duration} s, but ${caps.duration_s} s and at most ${K6_GRACE_S} s to finish were allowed`] : []),
    ...(requests > most ? [`CAP VIOLATED: ${requests} requests in ${duration} s are more than ${caps.rps} per second`] : []),
  ];
}

function caveatsOf(caps: LoadCaps, signsIn: boolean): string[] {
  return [
    `Observed only: one run with at most ${caps.vus} virtual user(s). It says nothing about capacity; use perf-export and your own load infrastructure for load, stress and soak tests.`,
    `The requests per second are held at the cap (${caps.rps}), so they do not show how many the application can serve. The latency does not contain the time a call waited for its turn.`,
    `No new journey starts after ${caps.duration_s} s. Running ones get at most ${K6_GRACE_S} s to finish, so the run can take longer.`,
    'k6 counts every answer of HTTP 400 or higher as failed, also one that the recording had. The checks compare each answer with the recording.',
    `There is no thinking time between the calls, and every user asks for the records of the recording${signsIn ? ', signed in as the same test account' : ''}.`,
  ];
}

const newRunId = (now: string): string => `run-${now.replace(/\.\d+Z$/, 'z').replace(/[^0-9TZz]/g, '').toLowerCase()}-${crypto.randomBytes(4).toString('hex')}`;

/**
 * Run an approved script once and save its numbers. Everything that can be refused
 * is refused before k6 starts. A run that did not go as recorded is a result, not
 * an error: it is saved as `failed`, and the caller decides the exit code.
 */
export async function perfRun(opts: PerfRunOptions): Promise<PerfRunResult> {
  try {
    const env = opts.env ?? process.env;
    const now = timeOf(opts.now);
    const { workspaceDir, controlDir } = openPerfControl(opts.workspaceDir);
    const { approval, script, meta, trace } = resolveApproval(controlDir, opts.approval, now);
    const caps = resolveCaps(opts, approval);

    const profile = loadEffectiveProfile(controlDir) ?? loadBuiltinTokenMartProfile();
    const target = resolveReplayTarget(opts, env, profile, trace);
    const origins = originsOf(target);
    const hosts = hostsOf(origins);
    if (hosts.join('\n') !== approval.target_hosts.join('\n')) fail(`the target ${hosts.join(', ')} is not what approval ${approval.id} names (${approval.target_hosts.join(', ')}); nothing was sent`);
    // The same hosts can still be the wrong way round, or without encryption.
    if (!sameOrigins(origins, approval.target_origins)) fail(`the target ${describeOrigins(origins)} is not what approval ${approval.id} names (${describeOrigins(approval.target_origins)}); nothing was sent`);
    const outTarget = opts.out === undefined ? undefined : resolveVisualReportOutPath(opts.out, workspaceDir, {
      hint: `the run is always saved in ${path.join(controlDir, RUNS_DIR)}/`, controlDir,
    });
    const accounts = resolveActorEnv(profile, env);
    const job = {
      k6: findK6(env, [workspaceDir, controlDir]), script, batchPerHost: approval.batch_per_host,
      scriptEnv: scriptEnv(meta.required_env_vars, target, accounts.env, env, 'the run'),
      profile, workspaceDir, controlDir, ...target, ...(opts.tmpRoot === undefined ? {} : { tmpRoot: opts.tmpRoot }),
    };

    const endTurn = takeTurn(controlDir);
    let result: LoadResult;
    try {
      const proxy = await startTargetProxy(profile, { allowRemoteTarget: opts.allowRemoteTarget === true, ...target, job: 'perf-run', auditLog: path.join(controlDir, 'egress.jsonl') });
      try {
        result = await runLoad({ ...job, proxyEnv: proxy?.env ?? {}, secrets: [...accounts.secrets, ...(proxy ? [proxy.authToken] : [])] }, caps);
      } finally {
        await proxy?.close().catch(() => {});
      }
    } finally {
      endTurn();
    }

    const problems = problemsOf(result, caps);
    const run: PerfLoadRun = {
      version: 1,
      kind: 'perf-load-run',
      observed_only: true,
      run_id: newRunId(now),
      approval_id: approval.id,
      approved_by: approval.approved_by,
      journey: approval.journey,
      mode: meta.mode,
      script_sha256: approval.script_sha256,
      target_hosts: hosts,
      target_origins: origins,
      batch_per_host: approval.batch_per_host,
      approved_caps: { vus: approval.max_vus, duration_s: approval.max_duration_s, rps: approval.max_rps },
      caps,
      started_at: now,
      k6_version: result.k6Version,
      k6_exit_code: result.exitCode,
      status: problems.length === 0 ? 'completed' : 'failed',
      problems,
      metrics: result.metrics,
      caveats: caveatsOf(caps, callsPerIteration(meta).signs_in),
    };
    const { files, markdown } = writePerfRun(controlDir, run);
    if (outTarget !== undefined) writeVisualReportCopy(outTarget, markdown);
    return { version: 1, observed_only: true, files, run };
  } catch (error) {
    if (error instanceof PerfLoadError) throw error;
    fail(error instanceof Error ? error.message : String(error));
  }
}
