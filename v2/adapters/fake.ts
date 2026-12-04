// Deterministic zero-cost adapter for unit, integration, and end-to-end
// orchestrator tests without calling any real model.
import fs from 'node:fs';
import path from 'node:path';
import { EMPTY_USAGE, type AdapterResult, type JobRequest, type ModelAdapter } from './types.ts';

export type FakeHandler = (req: JobRequest) => AdapterResult | Promise<AdapterResult>;

export class FakeAdapter implements ModelAdapter {
  readonly id = 'fake' as const;
  readonly calls: JobRequest[] = [];
  private readonly handler: FakeHandler;

  constructor(handler: FakeHandler) {
    this.handler = handler;
  }

  async run(req: JobRequest): Promise<AdapterResult> {
    this.calls.push(req);
    const res = await this.handler(req);
    // If the fake handler returned parsed output and didn't already write the file,
    // persist it to the expected output path so downstream deterministic gates see it.
    if (res.status === 'ok' && res.parsed !== undefined) {
      const absOut = path.join(req.workspaceDir, req.outputPath);
      if (!fs.existsSync(absOut)) {
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, JSON.stringify(res.parsed, null, 2) + '\n');
      }
    }
    return {
      ...res,
      usage: res.usage ?? EMPTY_USAGE('fake'),
      toolTrace: res.toolTrace ?? [],
      denials: res.denials ?? [],
    };
  }
}
