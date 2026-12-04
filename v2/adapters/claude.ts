// Subscription-only Claude CLI adapter (`claude -p`).
// Never reads or passes API keys; enforces strict isolation and per-role
// `dontAsk` permission profiles generated directly from v2/roles.yaml.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildClaudePermissions } from '../roles.ts';
import { redact } from '../../scripts/redact.ts';
import {
  cleanSubscriptionEnv,
  EMPTY_USAGE,
  extractJsonObject,
  isRateLimitMessage,
  readJsonIfExists,
  type AdapterResult,
  type JobRequest,
  type ModelAdapter,
} from './types.ts';

export type ClaudeAdapterOptions = {
  bin?: string;
  skipAuthCheck?: boolean;
};

function spawnCollect(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

export class ClaudeAdapter implements ModelAdapter {
  readonly id = 'claude' as const;
  private readonly bin: string;
  private readonly skipAuthCheck: boolean;

  constructor(opts: ClaudeAdapterOptions = {}) {
    this.bin = opts.bin ?? process.env.V2_CLAUDE_BIN ?? 'claude';
    this.skipAuthCheck = opts.skipAuthCheck ?? false;
  }

  async run(req: JobRequest): Promise<AdapterResult> {
    const started = Date.now();
    const env = cleanSubscriptionEnv(process.env, {
      QA_ROLE: req.role.id,
      QA_V2_JOB: req.jobId,
    });

    if (!this.skipAuthCheck) {
      const auth = await spawnCollect(this.bin, ['auth', 'status'], req.workspaceDir, env, 15_000);
      let loggedIn = false;
      try {
        const j = JSON.parse(auth.stdout) as { loggedIn?: boolean };
        loggedIn = j.loggedIn === true;
      } catch {
        loggedIn = false;
      }
      if (!loggedIn) {
        return {
          status: 'error',
          error: 'claude subscription login is not active (run `claude auth login`; API keys are never used)',
          usage: EMPTY_USAGE('api-equivalent'),
          toolTrace: [],
          denials: [],
          provider: 'claude',
          model: req.model,
        };
      }
    }

    const permDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-claude-perm-'));
    const permFile = path.join(permDir, `${req.role.id}.json`);
    try {
      const perms = buildClaudePermissions(req.role, req.area);
      fs.writeFileSync(permFile, JSON.stringify(perms, null, 2) + '\n');

      const args = [
        '-p',
        req.prompt,
        '--model',
        req.model,
        '--setting-sources',
        'project,local',
        '--settings',
        permFile,
        '--strict-mcp-config',
        '--no-session-persistence',
        '--output-format',
        'stream-json',
        '--verbose',
      ];
      if (req.options && typeof req.options.effort === 'string') {
        args.push('--effort', req.options.effort);
      }

      const res = await spawnCollect(this.bin, args, req.workspaceDir, env, req.timeoutMs ?? 600_000);
      const durationMs = Date.now() - started;

      const toolTrace: { tool: string; input: string }[] = [];
      const denials: string[] = [];
      const usage = EMPTY_USAGE('api-equivalent');
      usage.durationMs = durationMs;
      let resultText = '';

      for (const line of res.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
            const msg = ev.message as { content?: Array<Record<string, unknown>> };
            for (const block of msg.content ?? []) {
              if (block.type === 'tool_use') {
                const name = String(block.name ?? 'unknown');
                const inputStr = redact(JSON.stringify(block.input ?? {})).text;
                toolTrace.push({ tool: name, input: inputStr });
              }
            }
          } else if (ev.type === 'result') {
            if (typeof ev.result === 'string') resultText = ev.result;
            else if (typeof ev.error === 'string') resultText = ev.error;
            usage.costUsd = Number(ev.total_cost_usd ?? 0) || 0;
            usage.turns = Number(ev.num_turns ?? 0) || 0;
            if (ev.usage && typeof ev.usage === 'object') {
              const u = ev.usage as Record<string, unknown>;
              usage.inputTokens = Number(u.input_tokens ?? 0) || 0;
              usage.outputTokens = Number(u.output_tokens ?? 0) || 0;
              usage.cacheReadTokens = Number(u.cache_read_input_tokens ?? 0) || 0;
              usage.cacheCreationTokens = Number(u.cache_creation_input_tokens ?? 0) || 0;
            }
            if (Array.isArray(ev.permission_denials)) {
              for (const d of ev.permission_denials) {
                const obj = d as Record<string, unknown>;
                denials.push(redact(`${String(obj.tool_name ?? 'tool')}: ${JSON.stringify(obj.tool_input ?? {})}`).text);
              }
            }
          }
        } catch {
          // non-json line ignored
        }
      }

      const redactedResult = redact(resultText).text;
      const rawOutput = redact(res.stdout + (res.stderr ? `\n--- STDERR ---\n${res.stderr}` : '')).text;
      const combinedErr = redact(`${resultText}\n${res.stderr}`).text.trim();
      if (res.timedOut) {
        return { status: 'error', rawOutput, error: 'claude call timed out', usage, toolTrace, denials, provider: 'claude', model: req.model };
      }
      if (isRateLimitMessage(combinedErr)) {
        return {
          status: 'rate_limited',
          rawOutput,
          error: combinedErr,
          usage,
          toolTrace,
          denials,
          provider: 'claude',
          model: req.model,
        };
      }
      if (res.code !== 0) {
        return {
          status: 'error',
          rawOutput,
          error: combinedErr || `claude exited with code ${res.code}`,
          usage,
          toolTrace,
          denials,
          provider: 'claude',
          model: req.model,
        };
      }

      // Prefer file written to outputPath; otherwise extract JSON from resultText and write it.
      const absOut = path.join(req.workspaceDir, req.outputPath);
      const onDisk = readJsonIfExists(absOut);
      if (onDisk.exists && !onDisk.error) {
        return { status: 'ok', rawOutput: redactedResult || rawOutput, parsed: onDisk.value, usage, toolTrace, denials, provider: 'claude', model: req.model };
      }
      const extracted = extractJsonObject(resultText);
      if (extracted.ok) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, JSON.stringify(extracted.value, null, 2) + '\n');
        return { status: 'ok', rawOutput: redactedResult || rawOutput, parsed: extracted.value, usage, toolTrace, denials, provider: 'claude', model: req.model };
      }
      return {
        status: 'error',
        rawOutput: redactedResult || rawOutput,
        error: onDisk.error ? `invalid JSON at ${req.outputPath}: ${onDisk.error}` : extracted.error,
        usage,
        toolTrace,
        denials,
        provider: 'claude',
        model: req.model,
      };
    } finally {
      fs.rmSync(permDir, { recursive: true, force: true });
    }
  }
}
