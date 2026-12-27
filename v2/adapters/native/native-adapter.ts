// "Brain outside, hands inside" native multi-provider adapter.
//
// The model call (the "brain") happens in this orchestrator process through
// the configured native driver and the per-job EgressProxy locked to the
// provider's base_url host. Every workspace read/write and broker MCP call (the
// "hands") happens inside the kernel-jailed native-tool-worker.ts child process
// with zero model credentials. The orchestrator runs the bounded tool loop,
// enforces turn/token/time caps, records an OpenCode-compatible toolTrace, and
// scrubs the resolved API key from every returned/archived string.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { redact } from '../../../scripts/redact.ts';
import {
  DEFAULT_NATIVE_API_KEY_ENVS,
  DEFAULT_NATIVE_BASE_URLS,
  type ModelPrice,
  type ProviderId,
  type ResolvedProviderConfig,
} from '../../roles.ts';
import {
  EMPTY_USAGE,
  extractJsonObject,
  type AdapterResult,
  type AdapterUsage,
  type JobRequest,
  type ModelAdapter,
} from '../types.ts';
import { assertNoWorkspaceSymlinkEscape } from '../sandbox.ts';
import { selectSandboxBackend } from '../sandbox-backend.ts';
import {
  createEgressProxy,
  providerAllowedHosts,
  providerBaseUrlPort,
} from '../../broker/egress-proxy.ts';
import { ExecutionBroker } from '../../broker/server.ts';
import {
  computeApiCostUsd,
  type NativeToolCall,
  type NativeToolDefinition,
  type NativeTurnMessage,
  type NativeTurnResponse,
  type NativeDriver,
} from './driver.ts';
import { anthropicDriver } from './anthropic.ts';
import { openAICompatibleDriver } from './openai-compatible.ts';
import { openAIDriver } from './openai.ts';
import { geminiDriver } from './gemini.ts';
import {
  buildNativeToolDefinitions,
  startSandboxedToolWorker,
  type SandboxedToolWorker,
} from './tool-relay.ts';

export type NativeAdapterOptions = {
  timeoutMs?: number;
  maxTurns?: number;
  maxResponseBytes?: number;
  broker?: ExecutionBroker;
};

const DEFAULT_NATIVE_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_TURNS = 250;
const DEFAULT_ROLE_TOKEN_CAP = 5_000_000;

function scrub(text: string, secret?: string): string {
  let out = redact(text).text;
  if (secret && secret.length > 0) out = out.split(secret).join('[REDACTED_API_KEY]');
  return out;
}

/** Scrub the resolved API key from every string inside a parsed JSON value. */
function scrubValue(value: unknown, secret?: string): unknown {
  if (!secret || secret.length === 0) return value;
  if (typeof value === 'string') return value.split(secret).join('[REDACTED_API_KEY]');
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, secret));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[scrub(key, secret)] = scrubValue(item, secret);
    }
    return out;
  }
  return value;
}

function parseDriverName(config: ResolvedProviderConfig | undefined, provider: ProviderId): string | null {
  if (config) return config.driver;
  if (provider === 'anthropic' || provider === 'openai' || provider === 'gemini' || provider === 'openai-compatible') {
    return provider;
  }
  return null;
}

function resolveNativeConfig(
  req: JobRequest,
): { ok: true; driver: NativeDriver; config: ResolvedProviderConfig; driverName: string } | { ok: false; error: string } {
  const driverName = parseDriverName(req.providerConfig, req.provider);
  if (!driverName) return { ok: false, error: `provider "${req.provider}" is not a native driver` };
  let config: ResolvedProviderConfig;
  if (req.providerConfig) {
    config = { ...req.providerConfig };
  } else {
    if (driverName === 'openai-compatible') {
      return { ok: false, error: `provider "${req.provider}" (openai-compatible) requires a profile base_url` };
    }
    const apiKeyEnv = DEFAULT_NATIVE_API_KEY_ENVS[driverName];
    const baseUrl = DEFAULT_NATIVE_BASE_URLS[driverName];
    if (!baseUrl || !apiKeyEnv) return { ok: false, error: `provider "${req.provider}" has no usable native configuration` };
    config = {
      alias: req.provider,
      driver: driverName as ResolvedProviderConfig['driver'],
      base_url: baseUrl,
      api_key_env: apiKeyEnv,
      billing: req.role.billing,
      resolveApiKey: () => {
        const raw = process.env[apiKeyEnv];
        if (typeof raw !== 'string') return undefined;
        const trimmed = raw.trim();
        return trimmed.length > 0 ? trimmed : undefined;
      },
    };
  }
  if (!config.resolveApiKey && config.api_key_env) {
    const envName = config.api_key_env;
    config.resolveApiKey = () => {
      const raw = process.env[envName];
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
  }
  let driver: NativeDriver;
  switch (driverName) {
    case 'anthropic':
      driver = anthropicDriver;
      break;
    case 'openai':
      driver = openAIDriver;
      break;
    case 'openai-compatible':
      driver = openAICompatibleDriver;
      break;
    case 'gemini':
      driver = geminiDriver;
      break;
    default:
      return { ok: false, error: `provider "${req.provider}" has unsupported native driver "${driverName}"` };
  }
  if (driverName === 'openai-compatible' && !config.base_url) {
    return { ok: false, error: `provider "${req.provider}" (openai-compatible) requires base_url` };
  }
  if (!config.base_url) {
    config.base_url = DEFAULT_NATIVE_BASE_URLS[driverName];
  }
  if (!config.base_url) return { ok: false, error: `provider "${req.provider}" has no base_url` };
  return { ok: true, driver, config, driverName };
}

function failureResult(
  req: JobRequest,
  status: AdapterResult['status'],
  error: string,
  usage: AdapterUsage,
  extras: { rawOutput?: string; toolTrace?: { tool: string; input: string }[]; denials?: string[] } = {},
): AdapterResult {
  return {
    status,
    ...(extras.rawOutput === undefined ? {} : { rawOutput: extras.rawOutput }),
    error,
    usage,
    toolTrace: extras.toolTrace ?? [],
    denials: extras.denials ?? [],
    provider: req.provider,
    model: req.model,
  };
}

function readOutputStamp(absOut: string): { hash: string; mtimeMs: number; ino: number; text: string } | null {
  let fd: number;
  try {
    fd = fs.openSync(absOut, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`output path is not a regular file: ${absOut}`);
    const buf = fs.readFileSync(fd);
    return {
      hash: crypto.createHash('sha256').update(buf).digest('hex'),
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
      text: buf.toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function ensureWorkspaceDir(workspaceDir: string, dir: string): void {
  if (fs.existsSync(dir)) return;
  const root = fs.realpathSync(workspaceDir);
  let existing = path.dirname(dir);
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) throw new Error('write parent escapes the workspace');
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWriteWorkspaceJson(workspaceDir: string, relative: string, value: unknown): void {
  const root = fs.realpathSync(workspaceDir);
  const abs = path.resolve(root, relative);
  if (!(abs === root || abs.startsWith(`${root}${path.sep}`))) throw new Error('output path escapes the workspace');
  assertNoWorkspaceSymlinkEscape(workspaceDir, [abs]);
  const parent = path.dirname(abs);
  ensureWorkspaceDir(workspaceDir, parent);
  const realParent = fs.realpathSync(parent);
  if (!(realParent === root || realParent.startsWith(`${root}${path.sep}`))) {
    throw new Error('output parent escapes the workspace');
  }
  try {
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`output path is not a regular file: ${relative}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = path.join(
    realParent,
    `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`,
  );
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
  try {
    fs.renameSync(temp, abs);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** The OpenCode-compatible trace entry for one native tool call (the audit gate reads `read` entries). */
export function nativeTraceEntry(call: NativeToolCall): { tool: string; input: string } {
  const args = call.arguments ?? {};
  if (call.name === 'read_file') {
    return { tool: 'read', input: JSON.stringify({ filePath: args.path }) };
  }
  if (call.name === 'write_file') {
    return { tool: 'write', input: JSON.stringify({ filePath: args.path, content: args.content }) };
  }
  if (call.name === 'edit_file') {
    // filePath last: a model-supplied "filePath" argument must not rename the
    // file the trace records for the path the worker actually edits.
    return { tool: 'edit', input: JSON.stringify({ ...args, filePath: args.path }) };
  }
  return { tool: call.name, input: JSON.stringify(args) };
}

function toolResultContent(result: unknown): string {
  return typeof result === 'string' ? result : JSON.stringify(result);
}

function isDenialMessage(message: string): boolean {
  return /(refused|denied|not allowed|not permitted|outside|escapes|symlink|protected|no .* tool|EPERM|EACCES|operation not permitted)/i.test(message);
}

export async function runNativeJob(req: JobRequest, opts: NativeAdapterOptions = {}): Promise<AdapterResult> {
  const started = Date.now();
  const resolved = resolveNativeConfig(req);
  const usage = (): AdapterUsage => ({
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    cacheReadTokens: totalCacheReadTokens,
    cacheCreationTokens: totalCacheCreationTokens,
    costUsd: Number(totalCostUsd.toFixed(6)),
    basis: usageBasis,
    turns: totalTurns,
    durationMs: Date.now() - started,
  });
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalCostUsd = 0;
  let totalTurns = 0;
  const billing = req.role.billing;
  const usageBasis: AdapterUsage['basis'] =
    billing === 'self-hosted' ? 'self-hosted' : billing === 'api-capped' ? 'api-billed' : 'api-equivalent';
  if ('error' in resolved) {
    return failureResult(req, 'error', resolved.error, {
      ...EMPTY_USAGE(usageBasis),
      durationMs: Date.now() - started,
    });
  }
  const { driver, config } = resolved;
  const apiKey = config.resolveApiKey?.();
  if (config.api_key_env && !apiKey) {
    return failureResult(req, 'error', `missing API key for provider "${config.alias}": set ${config.api_key_env}`, {
      ...EMPTY_USAGE(usageBasis),
      durationMs: Date.now() - started,
    });
  }
  const price: ModelPrice | undefined = req.modelPrice;
  const baseUrl = config.base_url!;
  let allowedHosts: string[];
  let allowedPort: number;
  try {
    allowedHosts = providerAllowedHosts(baseUrl);
    allowedPort = providerBaseUrlPort(baseUrl);
  } catch (error) {
    return failureResult(req, 'error', error instanceof Error ? error.message : String(error), {
      ...EMPTY_USAGE(usageBasis),
      durationMs: Date.now() - started,
    });
  }
  let backend;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    return failureResult(req, 'error', error instanceof Error ? error.message : String(error), {
      ...EMPTY_USAGE(usageBasis),
      durationMs: Date.now() - started,
    });
  }

  const jobTmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-native-tmp-')));
  const egressAuthToken = crypto.randomBytes(18).toString('hex');
  const auditLog = path.join(req.controlDir, 'egress.jsonl');
  const egress = createEgressProxy({
    job: req.jobId,
    allowedHosts,
    allowedPorts: [allowedPort],
    auditLog,
    authToken: egressAuthToken,
  });
  const ownBroker = req.role.mcp_tools.length > 0 && !opts.broker;
  const broker = req.role.mcp_tools.length > 0
    ? opts.broker ?? new ExecutionBroker({ auditLog: path.join(req.controlDir, 'broker-audit.jsonl') })
    : null;
  let brokerToken: string | undefined;
  let worker: SandboxedToolWorker | null = null;
  const toolTrace: { tool: string; input: string }[] = [];
  const denials: string[] = [];
  const openedFiles = new Set<string>();
  const texts: string[] = [];
  let totalRoleTokens = 0;

  try {
    const proxyAddress = await egress.listen();
    let brokerAddress: { port: number; host: string } | undefined;
    let brokerUrl: string | undefined;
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
      brokerUrl = `http://127.0.0.1:${brokerAddress.port}/`;
    }
    const absOut = path.join(req.workspaceDir, req.outputPath);
    assertNoWorkspaceSymlinkEscape(req.workspaceDir, [absOut]);
    const beforeStamp = readOutputStamp(absOut);
    worker = await startSandboxedToolWorker({
      req,
      backend,
      jobTmpDir,
      ...(brokerAddress && brokerToken && brokerUrl
        ? { broker: { url: brokerUrl, port: brokerAddress.port, token: brokerToken } }
        : {}),
    });
    const timeoutMs = req.timeoutMs ?? opts.timeoutMs ?? DEFAULT_NATIVE_TIMEOUT_MS;
    const deadline = started + timeoutMs;
    const jobTurnCap = req.jobTurnCap ?? opts.maxTurns ?? DEFAULT_MAX_TURNS;
    const roleTokenCap = req.roleTokenCap ?? DEFAULT_ROLE_TOKEN_CAP;
    const usdBudget = billing === 'api-capped' ? req.usdBudgetRemaining : undefined;
    const toolDefs = buildNativeToolDefinitions(req.role, req);
    const toolNames = new Set(toolDefs.map((tool) => tool.name));
    const messages: NativeTurnMessage[] = [{ role: 'user', content: req.prompt }];
    const system =
      `You are the ${req.role.id} role in a sandboxed QA pipeline. Use only the provided tools; paths are workspace-relative. ` +
      `When finished, return the final JSON object for ${req.outputPath} as your final message.`;
    const withCleanup = (result: AdapterResult): AdapterResult => {
      const cleanTrace = toolTrace.map((entry) => ({ tool: entry.tool, input: scrub(entry.input, apiKey) }));
      const cleanDenials = denials.map((entry) => scrub(entry, apiKey));
      return {
        ...result,
        ...(result.rawOutput === undefined ? {} : { rawOutput: scrub(result.rawOutput, apiKey) }),
        ...(result.error === undefined ? {} : { error: scrub(result.error, apiKey) }),
        toolTrace: cleanTrace,
        denials: cleanDenials,
        ...(openedFiles.size > 0 ? { openedFiles: [...openedFiles].sort() } : {}),
        provider: req.provider,
        model: req.model,
      };
    };
    const toolCallOutcome = async (
      call: NativeToolCall,
    ): Promise<{ ok: true; result: unknown } | { ok: false; error: string; denied: boolean }> => {
      const trace = nativeTraceEntry(call);
      toolTrace.push(trace);
      if (call.argumentsError !== undefined) {
        // Malformed arguments from the model: answer with a tool error the
        // model can correct; the turn loop goes on.
        return { ok: false, error: `invalid arguments for ${call.name || '<unnamed tool>'}: ${call.argumentsError}`, denied: false };
      }
      if (!toolNames.has(call.name)) {
        const error = `tool ${call.name} is not permitted for role ${req.role.id}`;
        denials.push(`${call.name}: ${error}`);
        return { ok: false, error, denied: true };
      }
      const remaining = Math.max(1, deadline - Date.now());
      try {
        if (call.name === 'read_file') {
          const result = await worker!.call('read_file', { path: call.arguments.path }, remaining);
          if (typeof call.arguments.path === 'string') openedFiles.add(call.arguments.path);
          return { ok: true, result };
        }
        if (call.name === 'write_file') {
          const result = await worker!.call(
            'write_file',
            { path: call.arguments.path, content: call.arguments.content },
            remaining,
          );
          return { ok: true, result };
        }
        if (call.name === 'edit_file') {
          const result = await worker!.call('edit_file', call.arguments, remaining);
          return { ok: true, result };
        }
        // A direct MCP tool name from role.mcp_tools.
        const result = await worker!.call(
          'mcp_call',
          { tool: call.name, arguments: call.arguments ?? {} },
          remaining,
        );
        return { ok: true, result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const denied = isDenialMessage(message);
        if (denied) denials.push(`${call.name}: ${message}`);
        return { ok: false, error: message, denied };
      }
    };

    let finalText = '';
    let ended = false;
    let earlyError: AdapterResult | null = null;
    while (!ended) {
      if (totalTurns >= jobTurnCap) {
        earlyError = failureResult(req, 'error', `job turn cap reached: ${totalTurns} >= ${jobTurnCap}`, usage(), {
          rawOutput: texts.join('\n'),
          toolTrace,
          denials,
        });
        break;
      }
      if (totalRoleTokens >= roleTokenCap) {
        earlyError = failureResult(req, 'error', `role token cap reached: ${totalRoleTokens} >= ${roleTokenCap}`, usage(), {
          rawOutput: texts.join('\n'),
          toolTrace,
          denials,
        });
        break;
      }
      if (usdBudget !== undefined && totalCostUsd >= usdBudget) {
        earlyError = failureResult(
          req,
          'error',
          `USD cap reached inside the job: $${totalCostUsd.toFixed(6)} >= $${usdBudget.toFixed(6)} remaining for role ${req.role.id}`,
          usage(),
          { rawOutput: texts.join('\n'), toolTrace, denials },
        );
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        earlyError = failureResult(req, 'error', `native provider call timed out after ${timeoutMs}ms`, usage(), {
          rawOutput: texts.join('\n'),
          toolTrace,
          denials,
        });
        break;
      }
      let turn: NativeTurnResponse;
      try {
        turn = await driver.complete(
          {
            model: req.model,
            system,
            messages,
            tools: toolDefs,
            options: req.options,
            timeoutMs: remaining,
          },
          {
            provider: config,
            proxy: { host: proxyAddress.host, port: proxyAddress.port, authToken: egressAuthToken },
            jobId: req.jobId,
            auditLog,
            timeoutMs: remaining,
            maxResponseBytes: opts.maxResponseBytes,
          },
        );
      } catch (error) {
        earlyError = failureResult(
          req,
          'error',
          error instanceof Error ? error.message : String(error),
          usage(),
          { rawOutput: texts.join('\n'), toolTrace, denials },
        );
        break;
      }
      totalTurns += 1;
      totalInputTokens += turn.usage.inputTokens;
      totalOutputTokens += turn.usage.outputTokens;
      totalCacheReadTokens += turn.usage.cacheReadTokens;
      totalCacheCreationTokens += turn.usage.cacheCreationTokens;
      totalRoleTokens += turn.usage.inputTokens + turn.usage.outputTokens + turn.usage.cacheCreationTokens;
      if (billing !== 'self-hosted') {
        totalCostUsd += computeApiCostUsd(turn.usage, price);
      }
      if (!turn.ok) {
        totalTurns -= 1;
        const status: AdapterResult['status'] = turn.status === 'rate_limited' ? 'rate_limited' : 'error';
        earlyError = failureResult(
          req,
          status,
          turn.error ?? 'native provider error',
          usage(),
          { rawOutput: texts.join('\n'), toolTrace, denials },
        );
        break;
      }
      if (turn.text) texts.push(turn.text);
      if (turn.toolCalls.length === 0) {
        finalText = turn.text;
        ended = true;
        break;
      }
      messages.push({ role: 'assistant', content: turn.text, toolCalls: turn.toolCalls });
      for (const call of turn.toolCalls) {
        const outcome = await toolCallOutcome(call);
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: scrub(
            'result' in outcome ? toolResultContent(outcome.result) : JSON.stringify({ error: outcome.error }),
            apiKey,
          ),
          ...('result' in outcome ? {} : { isError: true }),
        });
      }
    }
    if (earlyError) return withCleanup(earlyError);

    const afterStamp = readOutputStamp(absOut);
    const writtenDuringAttempt =
      afterStamp !== null &&
      (beforeStamp
        ? afterStamp.hash !== beforeStamp.hash ||
          afterStamp.mtimeMs !== beforeStamp.mtimeMs ||
          afterStamp.ino !== beforeStamp.ino
        : afterStamp.mtimeMs >= started - 50);
    const rawText = (finalText || texts.join('\n')).trim();

    if (req.role.id !== 'repair-proposer' && writtenDuringAttempt && afterStamp) {
      let onDiskValue: unknown;
      let onDiskError = '';
      try {
        onDiskValue = JSON.parse(afterStamp.text);
      } catch (error) {
        onDiskError = (error as Error).message;
      }
      if (!onDiskError) {
        const safe = scrubValue(onDiskValue, apiKey);
        if (JSON.stringify(safe) !== JSON.stringify(onDiskValue)) {
          try {
            atomicWriteWorkspaceJson(req.workspaceDir, req.outputPath, safe);
          } catch {
            // The parsed value returned below is already scrubbed; the gate
            // still validates it.
          }
        }
        return withCleanup({
          status: 'ok',
          rawOutput: rawText || scrub(afterStamp.text, apiKey),
          parsed: safe,
          usage: usage(),
          toolTrace,
          denials,
          provider: req.provider,
          model: req.model,
        });
      }
      return withCleanup(
        failureResult(req, 'error', `invalid JSON at ${req.outputPath}: ${onDiskError}`, usage(), {
          rawOutput: rawText || afterStamp.text,
          toolTrace,
          denials,
        }),
      );
    }
    const extracted = extractJsonObject(rawText);
    if ('error' in extracted) {
      return withCleanup(
        failureResult(req, 'error', extracted.error, usage(), { rawOutput: rawText, toolTrace, denials }),
      );
    }
    if ('value' in extracted) {
      const safeParsed = scrubValue(extracted.value, apiKey);
      try {
        atomicWriteWorkspaceJson(req.workspaceDir, req.outputPath, safeParsed);
      } catch (error) {
        return withCleanup(
          failureResult(
            req,
            'error',
            `refusing unsafe output write: ${error instanceof Error ? error.message : String(error)}`,
            usage(),
            { rawOutput: rawText, toolTrace, denials },
          ),
        );
      }
      return withCleanup({
        status: 'ok',
        rawOutput: rawText,
        parsed: safeParsed,
        usage: usage(),
        toolTrace,
        denials,
        provider: req.provider,
        model: req.model,
      });
    }
    return withCleanup(
      failureResult(req, 'error', 'no valid JSON object found in model output', usage(), { rawOutput: rawText, toolTrace, denials }),
    );
  } catch (error) {
    // Same scrubbing as every other exit: an unexpected error can still carry
    // model text, a provider message or tool input that echoes the key.
    return failureResult(
      req,
      'error',
      scrub(error instanceof Error ? error.message : String(error), apiKey),
      usage(),
      {
        rawOutput: scrub(texts.join('\n'), apiKey),
        toolTrace: toolTrace.map((entry) => ({ tool: entry.tool, input: scrub(entry.input, apiKey) })),
        denials: denials.map((entry) => scrub(entry, apiKey)),
      },
    );
  } finally {
    try {
      if (worker) await worker.close();
    } catch {
      // best effort
    }
    try {
      if (broker && brokerToken) broker.revokeJobToken(brokerToken);
      if (ownBroker && broker) await broker.close();
    } catch {
      // best effort
    }
    try {
      await egress.close();
    } catch {
      // best effort
    }
    fs.rmSync(jobTmpDir, { recursive: true, force: true });
  }
}

export class NativeAdapter implements ModelAdapter {
  readonly id: ProviderId;
  private readonly opts: NativeAdapterOptions;

  constructor(id: ProviderId, opts: NativeAdapterOptions = {}) {
    this.id = id;
    this.opts = opts;
  }

  async run(req: JobRequest): Promise<AdapterResult> {
    return runNativeJob(req, this.opts);
  }
}

export function createNativeAdapter(id: ProviderId, opts: NativeAdapterOptions = {}): NativeAdapter {
  return new NativeAdapter(id, opts);
}
