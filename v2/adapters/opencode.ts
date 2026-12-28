// OpenCode CLI adapter (`opencode --standalone run --format json`).
// Defense-in-depth workspace isolation:
// 1. Native OpenCode permissions (`OPENCODE_CONFIG_CONTENT`) generated directly
//    from v2/roles.yaml (`tools`, `mcp_tools`, `writes`, `external_directory: deny`).
// 2. Per-job isolated OpenCode XDG directories (`XDG_DATA_HOME`, `XDG_STATE_HOME`,
//    `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`) under `<controlDir>/opencode-runtime/`
//    seeded with ONLY auth tables (ZERO prior sessions/messages/projects) and
//    removed in `finally` after the attempt ends.
// 3. A kernel-level jail from `selectSandboxBackend()` (sandbox-backend.ts):
//    Seatbelt on macOS, a container or bwrap on Linux. It denies all of $HOME
//    (including ~/.local/share/opencode and all home OpenCode dirs), repo,
//    controlDir, the shared temp roots, and host TMPDIR.
// 4. Per-attempt private TMPDIR/TEMP/TMP and an environment with all
//    `*_API_KEY` variables stripped unconditionally.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  buildOpenCodePermissions,
  DEFAULT_OPENCODE_TIMEOUT_SECONDS,
  isPlaceholderModel,
  resolveShardReadScope,
  resolveShardWriteScope,
} from '../roles.ts';
import { redact } from '../../scripts/redact.ts';
import { ROOT } from '../../control/lib.ts';
import { assertNoWorkspaceSymlinkEscape } from './sandbox.ts';
import { runSandboxedCommand, selectSandboxBackend, type JailSpec } from './sandbox-backend.ts';
import {
  cleanupIsolatedOpenCodeHome,
  prepareIsolatedOpenCodeHome,
  resolveCanonicalBin,
} from './opencode-home.ts';
import {
  cleanSubscriptionEnv,
  EMPTY_USAGE,
  extractJsonObject,
  isRateLimitMessage,
  type AdapterResult,
  type JobRequest,
  type ModelAdapter,
} from './types.ts';
import { createEgressProxy, defaultAllowedHostsForModel, type EgressProxy } from '../broker/egress-proxy.ts';
import { ExecutionBroker } from '../broker/server.ts';

export const DEFAULT_OPENCODE_TIMEOUT_MS = DEFAULT_OPENCODE_TIMEOUT_SECONDS * 1000;
/** Cut stalled upstream OpenCode calls after 4 minutes of zero stdout/stderr activity while allowing slow reasoning turns. */
export const DEFAULT_OPENCODE_IDLE_TIMEOUT_MS = 240_000;

export type OpenCodeAdapterOptions = {
  bin?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  sourceOpenCodeDbPath?: string;
  extraReadSubpaths?: string[];
  broker?: ExecutionBroker;
};

// Creates a declared write folder on the host, only when its nearest existing
// ancestor resolves inside the workspace.
function ensureWorkspaceDir(workspaceDir: string, dir: string): void {
  if (fs.existsSync(dir)) return;
  const root = fs.realpathSync(workspaceDir);
  let existing = path.dirname(dir);
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) return;
  fs.mkdirSync(dir, { recursive: true });
}

export class OpenCodeAdapter implements ModelAdapter {
  readonly id = 'opencode' as const;
  private readonly bin: string;
  readonly defaultTimeoutMs: number;
  readonly defaultIdleTimeoutMs: number;
  private readonly sourceOpenCodeDbPath?: string;
  private readonly extraReadSubpaths: string[];
  private readonly broker?: ExecutionBroker;

  constructor(opts: OpenCodeAdapterOptions = {}) {
    this.bin = opts.bin ?? process.env.V2_OPENCODE_BIN ?? 'opencode';
    this.defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_OPENCODE_TIMEOUT_MS;
    this.defaultIdleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_OPENCODE_IDLE_TIMEOUT_MS;
    this.sourceOpenCodeDbPath = opts.sourceOpenCodeDbPath;
    this.extraReadSubpaths = opts.extraReadSubpaths ?? [];
    this.broker = opts.broker;
  }

  async run(req: JobRequest): Promise<AdapterResult> {
    const started = Date.now();
    if (isPlaceholderModel(req.model)) {
      return {
        status: 'error',
        error: `placeholder model "${req.model}" is not configured for role "${req.role.id}"; set a real OpenCode model in v2/roles.yaml before running`,
        usage: EMPTY_USAGE('api-equivalent'),
        toolTrace: [],
        denials: [],
        provider: 'opencode',
        model: req.model,
      };
    }
    let backend;
    try {
      backend = selectSandboxBackend();
    } catch (error) {
      return {
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        usage: EMPTY_USAGE('api-equivalent'),
        toolTrace: [],
        denials: [],
        provider: 'opencode',
        model: req.model,
      };
    }

    const hostTmp = os.tmpdir();
    const jobTmpDir = fs.realpathSync(fs.mkdtempSync(path.join(hostTmp, 'v2-oc-tmp-')));
    const egressAuthToken = crypto.randomBytes(18).toString('hex');
    const egress = createEgressProxy({
      job: req.jobId,
      allowedHosts: defaultAllowedHostsForModel(req.model),
      auditLog: path.join(req.controlDir, 'egress.jsonl'),
      authToken: egressAuthToken,
    });
    // Any role with MCP tools gets a job-scoped broker, including the JSON
    // roles whose only tool is the read-only validate_output gate.
    const ownBroker = req.role.mcp_tools.length > 0 && !this.broker;
    const broker = req.role.mcp_tools.length > 0 ? this.broker ?? new ExecutionBroker({
      auditLog: path.join(req.controlDir, 'broker-audit.jsonl'),
    }) : null;
    let brokerToken: string | undefined;
    let isolatedHome: ReturnType<typeof prepareIsolatedOpenCodeHome> | undefined;

    try {
      const proxyAddress = await egress.listen();
      let brokerAddress: { port: number; host: string } | undefined;
      if (broker) {
        brokerAddress = await broker.listen();
        brokerToken = broker.registerJobToken({
          jobId: req.jobId,
          role: req.role.id,
          area: req.area,
          allowedTools: req.role.mcp_tools,
          workspaceDir: req.workspaceDir,
          controlDir: req.controlDir,
          outputPath: req.outputPath,
          ...(req.allowRemoteTarget === undefined ? {} : { allowRemoteTarget: req.allowRemoteTarget }),
          ...(req.gateContext === undefined ? {} : { gateContext: req.gateContext }),
          ...(req.specCases === undefined ? {} : { specCases: req.specCases }),
        });
      }

      isolatedHome = prepareIsolatedOpenCodeHome({
        controlDir: req.controlDir,
        jobId: req.jobId,
        attempt: req.attempt,
        sourceDbPath: this.sourceOpenCodeDbPath,
        role: { model: req.model, billing: req.role.billing },
      });

      const readScope = resolveShardReadScope(req.workspaceDir, req.role, {
        area: req.area,
        scope: req.area === 'triage' ? 'triage' : 'area',
        date: req.date,
      });
      const writeScope = resolveShardWriteScope(req.workspaceDir, req.role, { area: req.area, date: req.date });
      // A single-file write target is granted on the file only, so the jailed role
      // cannot create a missing parent folder (nothing else creates work/audit/).
      for (const dir of [...writeScope.writeSubpaths, ...writeScope.writeLiterals.map((file) => path.dirname(file))]) {
        ensureWorkspaceDir(req.workspaceDir, dir);
      }
      const perms = buildOpenCodePermissions(
        req.role,
        req.area,
        brokerAddress && brokerToken
          ? { url: ['http:', '', `${brokerAddress.host}:${brokerAddress.port}`].join('/'), token: brokerToken }
          : undefined,
        { mappedSpecs: readScope.mappedSpecs, mappedHelpers: readScope.mappedHelpers },
      );
      // Project workspaces carry a clean Playwright config beside support.ts;
      // the role's write permissions must deny it just like the bench harness.
      if (fs.existsSync(path.join(req.workspaceDir, 'e2e', 'web', 'playwright.config.mjs'))) {
        for (const rules of [perms.permission.write, perms.permission.edit]) {
          if (rules && typeof rules === 'object' && !Array.isArray(rules)) {
            (rules as Record<string, string>)['e2e/web/playwright.config.mjs'] = 'deny';
          }
        }
      }
      const env = cleanSubscriptionEnv(process.env, {
        QA_ROLE: req.role.id,
        QA_V2_JOB: req.jobId,
        TMPDIR: jobTmpDir,
        TEMP: jobTmpDir,
        TMP: jobTmpDir,
        XDG_DATA_HOME: isolatedHome.dataHome,
        XDG_STATE_HOME: isolatedHome.stateHome,
        XDG_CACHE_HOME: isolatedHome.cacheHome,
        XDG_CONFIG_HOME: isolatedHome.configHome,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(perms),
        HTTPS_PROXY: ['http:', '', `job:${egressAuthToken}@127.0.0.1:${proxyAddress.port}`].join('/'),
        https_proxy: ['http:', '', `job:${egressAuthToken}@127.0.0.1:${proxyAddress.port}`].join('/'),
        HTTP_PROXY: ['http:', '', `job:${egressAuthToken}@127.0.0.1:${proxyAddress.port}`].join('/'),
        http_proxy: ['http:', '', `job:${egressAuthToken}@127.0.0.1:${proxyAddress.port}`].join('/'),
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      });

      const absOut = path.join(req.workspaceDir, req.outputPath);
      try {
        assertNoWorkspaceSymlinkEscape(req.workspaceDir, [absOut]);
      } catch (error) {
        // A granted workspace path that is a symlink: refuse this attempt
        // (archived like any failed attempt) instead of crashing the run.
        return {
          status: 'error',
          error: `refusing to jail the attempt: ${(error as Error).message}`,
          usage: EMPTY_USAGE('api-equivalent'),
          toolTrace: [],
          denials: [],
          provider: 'opencode',
          model: req.model,
        };
      }

      const resolvedBin = resolveCanonicalBin(this.bin);
      const variant = req.options && typeof req.options.variant === 'string' ? req.options.variant : null;
      const modelArg = variant && !req.model.includes('#') ? `${req.model}#${variant}` : req.model;
      const ocArgs = ['--standalone', 'run', '-m', modelArg, '--format', 'json', '--auto', '--archived', req.prompt];
      const readNoFollow = (): { buf: Buffer; stat: fs.Stats } | null => {
        let fd: number;
        try {
          fd = fs.openSync(absOut, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') return null;
          throw err;
        }
        try {
          const stat = fs.fstatSync(fd);
          const buf = fs.readFileSync(fd);
          return { buf, stat };
        } finally {
          fs.closeSync(fd);
        }
      };
      // A file left by an earlier attempt is accepted only if this attempt
      // wrote it: new bytes, or the same bytes rewritten (new mtime or inode).
      const diskStamp = (): { hash: string; mtimeMs: number; ino: number; text: string } | null => {
        const opened = readNoFollow();
        if (!opened) return null;
        return {
          hash: crypto.createHash('sha256').update(opened.buf).digest('hex'),
          mtimeMs: opened.stat.mtimeMs,
          ino: opened.stat.ino,
          text: opened.buf.toString('utf8'),
        };
      };
      let beforeDisk: ReturnType<typeof diskStamp>;
      try {
        beforeDisk = diskStamp();
      } catch (error) {
        return {
          status: 'error',
          error: `refusing to read output path: ${(error as Error).message}`,
          usage: EMPTY_USAGE('api-equivalent'),
          toolTrace: [],
          denials: [],
          provider: 'opencode',
          model: req.model,
        };
      }

      const jail: JailSpec = {
        kind: 'agent',
        workspaceDir: req.workspaceDir,
        controlDir: req.controlDir,
        jobTmpDir,
        opencodeHomeDir: isolatedHome.rootDir,
        allowNodeModulesAndPlaywright: false,
        repoRoot: ROOT,
        // Workspace scope and host paths stay apart: only the first is
        // narrowed and symlink-checked as workspace reads.
        readSubpaths: readScope.readSubpaths,
        readLiterals: readScope.readLiterals,
        extraReadSubpaths: this.extraReadSubpaths,
        writeSubpaths: writeScope.writeSubpaths,
        writeLiterals: writeScope.writeLiterals,
        networkMode: 'loopback',
        // The Linux backends bridge exactly these host ports. Seatbelt keeps
        // all of loopback open (no exactLoopbackPorts): `opencode --standalone
        // run` spawns `opencode serve --stdio --port 0` and its client connects
        // to that ephemeral loopback port, so exact-port rules fail every run
        // with "Transport: EPERM" (checked on OpenCode 2.4.3). The egress proxy
        // (per-job Proxy-Authorization) and the broker (per-job bearer token)
        // authenticate their callers instead.
        allowedLoopbackPorts: brokerAddress ? [brokerAddress.port] : [],
        egressProxy: { host: '127.0.0.1', port: proxyAddress.port, authToken: egressAuthToken },
        cwd: req.workspaceDir,
      };
      const idleTimeoutMs = req.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
      const res = await runSandboxedCommand(backend, jail, resolvedBin, ocArgs, env, {
        timeoutMs: req.timeoutMs ?? this.defaultTimeoutMs,
        idleTimeoutMs,
        graceMs: 5_000,
      });
      const durationMs = Date.now() - started;

      const toolTrace: { tool: string; input: string }[] = [];
      const denials: string[] = [];
      const usage = EMPTY_USAGE('api-equivalent');
      usage.durationMs = durationMs;
      const textParts: string[] = [];
      let errorMsg = '';

      for (const line of res.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          if (ev.type === 'text' && ev.part && typeof ev.part === 'object') {
            const t = (ev.part as { text?: unknown }).text;
            if (typeof t === 'string') textParts.push(t);
          } else if (ev.type === 'tool_use' && ev.part && typeof ev.part === 'object') {
            const p = ev.part as {
              tool?: string;
              state?: { input?: unknown; status?: string; error?: string; output?: string };
            };
            const toolName = String(p.tool ?? 'tool');
            const fullInput = redact(JSON.stringify(p.state?.input ?? {})).text;
            toolTrace.push({ tool: toolName, input: fullInput });
            const stErr = String(p.state?.error ?? '');
            const stOut = String(p.state?.output ?? '');
            if (
              p.state?.status === 'error' &&
              /(denied|permission|operation not permitted|EPERM|EACCES|rejected)/i.test(`${stErr} ${stOut}`)
            ) {
              denials.push(redact(`${toolName}: ${fullInput} -> ${stErr || stOut}`).text);
            }
          } else if (ev.type === 'step_finish' && ev.part && typeof ev.part === 'object') {
            const p = ev.part as {
              cost?: number;
              tokens?: { input?: number; output?: number; cache?: { read?: number; write?: number } };
            };
            usage.turns += 1;
            usage.costUsd += Number(p.cost ?? 0) || 0;
            usage.inputTokens += Number(p.tokens?.input ?? 0) || 0;
            usage.outputTokens += Number(p.tokens?.output ?? 0) || 0;
            usage.cacheReadTokens += Number(p.tokens?.cache?.read ?? 0) || 0;
            usage.cacheCreationTokens += Number(p.tokens?.cache?.write ?? 0) || 0;
          } else if (ev.type === 'error') {
            errorMsg = redact(JSON.stringify(ev.error ?? ev.message ?? ev)).text;
          }
        } catch {
          // non-json line ignored
        }
      }

      const resultText = redact(textParts.join('\n')).text.trim();
      const rawOutput = redact(res.stdout + (res.stderr ? `\n--- STDERR ---\n${res.stderr}` : '')).text;
      const combinedErr = redact(`${errorMsg}\n${res.stderr}\n${resultText}`).text.trim();
      if (res.timedOut) {
        const reason = res.timedOutBy === 'idle'
          ? `opencode call timed out (no output for ${Math.round(idleTimeoutMs / 1000)}s)`
          : 'opencode call timed out';
        return { status: 'error', rawOutput, error: reason, usage, toolTrace, denials, provider: 'opencode', model: req.model };
      }
      if (isRateLimitMessage(combinedErr)) {
        return {
          status: 'rate_limited',
          rawOutput,
          error: combinedErr,
          usage,
          toolTrace,
          denials,
          provider: 'opencode',
          model: req.model,
        };
      }
      if (res.status !== 0 || errorMsg) {
        return {
          status: 'error',
          rawOutput,
          error: errorMsg || combinedErr || `opencode exited with code ${res.status}`,
          usage,
          toolTrace,
          denials,
          provider: 'opencode',
          model: req.model,
        };
      }

      let afterDisk: ReturnType<typeof diskStamp>;
      try {
        assertNoWorkspaceSymlinkEscape(req.workspaceDir, [absOut]);
        afterDisk = diskStamp();
      } catch (error) {
        return {
          status: 'error',
          rawOutput: resultText || rawOutput,
          error: `refusing unsafe output path: ${(error as Error).message}`,
          usage,
          toolTrace,
          denials,
          provider: 'opencode',
          model: req.model,
        };
      }
      let onDiskValue: unknown;
      let onDiskError: string | undefined;
      if (afterDisk) {
        try {
          onDiskValue = JSON.parse(afterDisk.text);
        } catch (err) {
          onDiskError = (err as Error).message;
        }
      }
      const writtenDuringAttempt =
        afterDisk !== null &&
        (beforeDisk
          ? afterDisk.hash !== beforeDisk.hash || afterDisk.mtimeMs !== beforeDisk.mtimeMs || afterDisk.ino !== beforeDisk.ino
          : afterDisk.mtimeMs >= started - 50);

      if (writtenDuringAttempt && !onDiskError) {
        return { status: 'ok', rawOutput: resultText || rawOutput, parsed: onDiskValue, usage, toolTrace, denials, provider: 'opencode', model: req.model };
      }
      const extracted = extractJsonObject(resultText);
      if (extracted.ok) {
        try {
          assertNoWorkspaceSymlinkEscape(req.workspaceDir, [absOut]);
          ensureWorkspaceDir(req.workspaceDir, path.dirname(absOut));
          const fd = fs.openSync(
            absOut,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
            0o644,
          );
          try {
            fs.writeFileSync(fd, JSON.stringify(extracted.value, null, 2) + '\n');
          } finally {
            fs.closeSync(fd);
          }
        } catch (error) {
          return {
            status: 'error',
            rawOutput: resultText || rawOutput,
            error: `refusing unsafe output write: ${(error as Error).message}`,
            usage,
            toolTrace,
            denials,
            provider: 'opencode',
            model: req.model,
          };
        }
        return { status: 'ok', rawOutput: resultText || rawOutput, parsed: extracted.value, usage, toolTrace, denials, provider: 'opencode', model: req.model };
      }
      const extractedError = (extracted as { ok: false; error: string }).error;
      return {
        status: 'error',
        rawOutput: resultText || rawOutput,
        error: onDiskError
          ? `invalid JSON at ${req.outputPath}: ${onDiskError}`
          : extractedError,
        usage,
        toolTrace,
        denials,
        provider: 'opencode',
        model: req.model,
      };
    } finally {
      if (broker && brokerToken) broker.revokeJobToken(brokerToken);
      if (ownBroker && broker) await broker.close();
      await egress.close();
      fs.rmSync(jobTmpDir, { recursive: true, force: true });
      if (isolatedHome) cleanupIsolatedOpenCodeHome(isolatedHome);
    }
  }
}
