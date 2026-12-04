// External / T3-Code bridge adapter for providers accessed through T3 Code's
// orchestration layer (such as Antigravity / Gemini 4 Neon).
//
// Writes a self-contained job packet to `<controlDir>/jobs/<jobId>/request.json`.
// If `<controlDir>/jobs/<jobId>/response.json` already exists (dropped in by a
// T3 supervisor using `delegate_task`), ingests it and returns `ok`.
// Otherwise returns `pending_external` so the orchestrator checkpoints cleanly.
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderId } from '../roles.ts';
import {
  EMPTY_USAGE,
  isRateLimitMessage,
  readJsonIfExists,
  type AdapterResult,
  type AdapterUsage,
  type JobRequest,
  type ModelAdapter,
} from './types.ts';

export type ExternalJobPacket = {
  version: 2;
  jobId: string;
  role: string;
  area?: string;
  attempt: number;
  provider: ProviderId;
  model: string;
  options?: Record<string, unknown>;
  workspaceDir: string;
  outputPath: string;
  contextFiles: string[];
  tools: string[];
  bashAllow: string[];
  prompt: string;
  createdAt: string;
};

export type ExternalJobResponse = {
  status: 'ok' | 'rate_limited' | 'error';
  output?: unknown;
  rawOutput?: string;
  error?: string;
  usage?: Partial<AdapterUsage>;
  toolTrace?: { tool: string; input: string }[];
  denials?: string[];
  openedFiles?: string[];
  missingMetrics?: string[];
};

export class T3BridgeAdapter implements ModelAdapter {
  readonly id: ProviderId;

  constructor(provider: ProviderId = 'antigravity') {
    this.id = provider;
  }

  async run(req: JobRequest): Promise<AdapterResult> {
    const jobDir = path.join(req.controlDir, 'jobs', req.jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const reqFile = path.join(jobDir, 'request.json');
    const respFile = path.join(jobDir, 'response.json');

    const packet: ExternalJobPacket = {
      version: 2,
      jobId: req.jobId,
      role: req.role.id,
      area: req.area,
      attempt: req.attempt,
      provider: req.provider,
      model: req.model,
      options: req.options,
      workspaceDir: req.workspaceDir,
      outputPath: req.outputPath,
      contextFiles: req.contextFiles,
      tools: req.role.tools,
      bashAllow: req.role.bash_allow,
      prompt: req.prompt,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(reqFile, JSON.stringify(packet, null, 2) + '\n');

    // Check if response.json has been provided
    const resp = readJsonIfExists(respFile);
    if (!resp.exists) {
      // Also accept if the external agent already wrote the target outputPath directly
      // only when a companion meta/response file exists — avoid reading stale outputs.
      return {
        status: 'pending_external',
        usage: EMPTY_USAGE('api-equivalent'),
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
        externalRequestPath: reqFile,
      };
    }
    if (resp.error || !resp.value || typeof resp.value !== 'object') {
      return {
        status: 'error',
        error: `invalid external response at ${respFile}: ${resp.error ?? 'not an object'}`,
        usage: EMPTY_USAGE('api-equivalent'),
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
        externalRequestPath: reqFile,
      };
    }

    const r = resp.value as ExternalJobResponse;
    const usage: AdapterUsage = { ...EMPTY_USAGE('api-equivalent'), ...(r.usage ?? {}) };
    if (r.status === 'rate_limited' || (r.error && isRateLimitMessage(r.error))) {
      return {
        status: 'rate_limited',
        error: r.error ?? 'rate limited',
        usage,
        toolTrace: r.toolTrace ?? [],
        denials: r.denials ?? [],
        provider: req.provider,
        model: req.model,
        externalRequestPath: reqFile,
      };
    }
    if (r.status !== 'ok') {
      return {
        status: 'error',
        error: r.error ?? 'external job failed',
        usage,
        toolTrace: r.toolTrace ?? [],
        denials: r.denials ?? [],
        provider: req.provider,
        model: req.model,
        externalRequestPath: reqFile,
      };
    }

    const absOut = path.join(req.workspaceDir, req.outputPath);
    if (r.output !== undefined) {
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, JSON.stringify(r.output, null, 2) + '\n');
      return {
        status: 'ok',
        rawOutput: r.rawOutput ?? JSON.stringify(r.output, null, 2),
        parsed: r.output,
        usage,
        toolTrace: r.toolTrace ?? [],
        denials: r.denials ?? [],
        openedFiles: r.openedFiles,
        missingMetrics: r.missingMetrics,
        provider: req.provider,
        model: req.model,
        externalRequestPath: reqFile,
      };
    }
    const onDisk = readJsonIfExists(absOut);
    if (onDisk.exists && !onDisk.error) {
      return {
        status: 'ok',
        rawOutput: r.rawOutput ?? fs.readFileSync(absOut, 'utf8'),
        parsed: onDisk.value,
        usage,
        toolTrace: r.toolTrace ?? [],
        denials: r.denials ?? [],
        openedFiles: r.openedFiles,
        missingMetrics: r.missingMetrics,
        provider: req.provider,
        model: req.model,
        externalRequestPath: reqFile,
      };
    }
    return {
      status: 'error',
      rawOutput: r.rawOutput,
      error: `external response marked ok but neither output nor valid ${req.outputPath} was present`,
      usage,
      toolTrace: r.toolTrace ?? [],
      denials: r.denials ?? [],
      openedFiles: r.openedFiles,
      missingMetrics: r.missingMetrics,
      provider: req.provider,
      model: req.model,
      externalRequestPath: reqFile,
    };
  }
}
