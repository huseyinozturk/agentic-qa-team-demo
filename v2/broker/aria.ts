import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { runSandboxedCommand, selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec, type BrokerJob } from './tools.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { resolveActorEnv, scrubSecrets, scrubSecretsDeep } from '../orchestrator/actor-env.ts';
import { assertTargetEgress, startTargetProxy } from '../orchestrator/target-egress.ts';

export type AriaWorkerOptions = {
  jobTmpRoot?: string;
  webUrl?: string;
  apiUrl?: string;
};

export async function runAriaWorker(
  job: BrokerJob,
  worker: string,
  input: string,
  opts: AriaWorkerOptions = {},
): Promise<unknown> {
  const root = fs.mkdtempSync(path.join(opts.jobTmpRoot ?? os.tmpdir(), 'qa-broker-aria-'));
  let targetProxy: Awaited<ReturnType<typeof startTargetProxy>> = null;
  try {
    let backend;
    try {
      backend = selectSandboxBackend();
    } catch (error) {
      return { __toolError: error instanceof Error ? error.message : String(error) };
    }
    let profile: TargetProfile;
    try {
      const resolvedControlDir = job.controlDir ?? `${path.resolve(job.workspaceDir)}.control`;
      profile = job.profile ?? loadEffectiveProfile(resolvedControlDir) ?? loadBuiltinTokenMartProfile();
    } catch (error) {
      // Fail closed: a corrupt or linked effective profile must never fall
      // back to the bench app's sign-in against a project target.
      return { __toolError: `aria_snapshot could not load the target profile: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (profile.project !== 'tokenmart') {
      // The worker's signed-in modes are the bench app's own sign-in (an OTP
      // mailbox, its session storage keys and a bench order). A project
      // target signs in only through its support module inside a spec, so
      // only guest snapshots of a route are allowed here.
      let request: { as?: unknown; new_order?: unknown } = {};
      try {
        request = JSON.parse(input) as typeof request;
      } catch {
        return { __toolError: 'aria_snapshot input is not valid JSON' };
      }
      if (request.as !== 'guest' || request.new_order === true) {
        return {
          __toolError:
            `aria_snapshot for project "${profile.project}" supports only as: "guest" with a route; ` +
            'signed-in screens are reached through the support module helpers inside a spec',
        };
      }
    }
    const webUrl = opts.webUrl ?? job.webUrl ?? process.env.WEB_URL ?? profile.surfaces.web.base_url;
    const apiUrl = opts.apiUrl ?? job.apiUrl ?? process.env.API_URL ?? profile.surfaces.api.base_url;
    let plan: ReturnType<typeof assertTargetEgress>;
    try {
      plan = assertTargetEgress(profile, {
        allowRemoteTarget: job.allowRemoteTarget,
        apiUrl,
        webUrl,
      });
    } catch (error) {
      return { __toolError: error instanceof Error ? error.message : String(error) };
    }
    const actor = resolveActorEnv(profile);
    try {
      targetProxy = plan.remote
        ? await startTargetProxy(profile, {
            allowRemoteTarget: job.allowRemoteTarget,
            apiUrl,
            webUrl,
            job: `aria-${job.jobId}`,
            ...(job.controlDir ? { auditLog: path.join(job.controlDir, 'egress.jsonl') } : {}),
          })
        : null;
    } catch (error) {
      return { __toolError: error instanceof Error ? error.message : String(error) };
    }
    const workerEnv = buildRunnerEnv(job.workspaceDir, root, {
      WEB_URL: webUrl,
      API_URL: apiUrl,
      ARIA_INPUT: input,
      ...actor.env,
      ...(targetProxy?.env ?? {}),
    });
    // The worker imports the runner's page helpers and Playwright from the
    // repository, so it gets the same jail as a spec run plus its own file.
    const jail = runnerJailSpec(job.workspaceDir, root, workerEnv, {
      controlDir: job.controlDir,
      extraRead: [worker],
    });
    const res = await runSandboxedCommand(backend, jail, process.execPath, [worker], workerEnv, { timeoutMs: 120_000 });
    const stdout = scrubSecrets(res.stdout, actor.secrets);
    const stderr = scrubSecrets(res.stderr, actor.secrets);
    let parsed: any;
    try {
      parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}');
    } catch {
      return { __toolError: (stderr || stdout || 'aria worker failed').slice(-1500) };
    }
    return parsed.ok ? scrubSecretsDeep(parsed.value, actor.secrets) : { __toolError: scrubSecrets(parsed.error ?? 'aria snapshot failed', actor.secrets) };
  } finally {
    await targetProxy?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
