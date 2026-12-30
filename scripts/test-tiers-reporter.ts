// node:test reporter for scripts/test-tiers.ts: one JSON line per finished test,
// so a tier run can say what was skipped and why, file by file.

export interface TierEvent {
  file: string;
  name: string;
  nesting: number;
  outcome: 'passed' | 'failed' | 'skipped' | 'todo';
  reason?: string;
}

interface SourceEvent {
  type: string;
  data: {
    file?: string;
    name?: string;
    nesting?: number;
    skip?: string | boolean;
    todo?: string | boolean;
    details?: { type?: string };
  };
}

export default async function* tierReporter(source: AsyncIterable<SourceEvent>): AsyncGenerator<string> {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const skipped = data.skip !== undefined && data.skip !== false;
    // A passing suite is not a test; keep skipped suites (children emit no event) and failed suites (e.g. failing hooks).
    if (data.details?.type === 'suite' && !skipped && type !== 'test:fail') continue;
    const event: TierEvent = {
      file: data.file ?? '',
      name: data.name ?? '',
      nesting: data.nesting ?? 0,
      outcome: skipped ? 'skipped' : data.todo !== undefined && data.todo !== false ? 'todo' : type === 'test:pass' ? 'passed' : 'failed',
      ...(typeof data.skip === 'string' && data.skip ? { reason: data.skip } : {}),
    };
    yield `${JSON.stringify(event)}\n`;
  }
}
