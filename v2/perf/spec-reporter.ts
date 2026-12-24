// Playwright reporter of a spec profile, jail side (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md).
//
// It notes when each check, tagged step and action of the spec ran, takes the
// recorded calls from the worker (spec-attach.ts), and prints everything as one
// line at the end. It keeps no title: the title of an action can hold a typed
// password. Of a check or a step only the check item ids in its title are kept.
import { StringDecoder } from 'node:string_decoder';
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestError, TestResult, TestStep } from '@playwright/test/reporter';
import { CAPTURE_SESSION_STARTED } from '../orchestrator/actor-env.ts';
import type { WorkerLine } from './spec-attach.ts';
import { LINE_PREFIX_ENV, MAX_MARKS, MAX_REQUESTS, type RawMark, type RawSpecRun } from './types.ts';

/** The last line; the host drops `session_values` after scrubbing with them. */
export type SpecRunLine = {
  value: RawSpecRun;
  session_values: string[];
  /** Why no test ran, in Playwright's words. Empty when a session may have existed by then. */
  load_error: string;
};

const ITEM_ID_RE = /\b([a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+)\b/g;
/** Playwright's title of a check without a message of its own: it quotes the matcher, not an item id. */
const UNNAMED_CHECK_RE = /^Expect "/;
/**
 * Titles of calls that only look, wait or tidy up. Every other call counts as an
 * action, also one this list does not know: that makes the window of a check
 * shorter, so a call is rather left without a check than given to a wrong one.
 * The HTTP methods are calls of the test's own client, not of the page.
 */
const PASSIVE_RE =
  /^(?:Aria snapshot|Clear (?:console|page)|Close |Create |Expect |Get |Is |Launch |PDF|Pause$|Query |Register |Screenshot|Start |Stop |Unregister |Wait for |(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) )/;
/** How Node reports a write that the jail refused. */
const REFUSED_WRITE_RE = /\bE(?:PERM|ACCES|ROFS): [a-z -]+, [a-z]+ '/;
const MAX_ERROR_CHARS = 2_000;

function within(step: TestStep, category: string): boolean {
  for (let parent = step.parent; parent; parent = parent.parent) if (parent.category === category) return true;
  return false;
}

export default class PerfReporter implements Reporter {
  private readonly prefix = process.env[LINE_PREFIX_ENV] ?? '';
  /** When the first test began; what Playwright does before that is no part of the journey. */
  private startedAt = Date.now();
  private readonly tests: string[] = [];
  private readonly numbers = new Map<TestResult, number>();
  private readonly marks: RawMark[] = [];
  private readonly markOf = new Map<TestStep, number>();
  private readonly run: Pick<RawSpecRun, 'contexts_opened' | 'contexts_recorded' | 'contexts_unreadable' | 'write_refused' | 'requests' | 'omitted'> = {
    contexts_opened: 0, contexts_recorded: 0, contexts_unreadable: 0, write_refused: false, requests: [], omitted: 0,
  };
  private readonly sessionValues = new Set<string>();
  /** The line that is still arriving from the worker. */
  private pending = '';
  private readonly decoder = new StringDecoder('utf8');
  private projects = 0;
  private loadError = '';
  /** A global setup can sign in before any test starts. */
  private globalSetup = true;

  onBegin(config: FullConfig, suite: Suite): void {
    this.globalSetup = Boolean(config.globalSetup);
    this.projects = suite.suites.filter((project) => project.allTests().length > 0).length;
  }

  onTestBegin(_test: TestCase, result: TestResult): void {
    // From here on a session may exist, so the host quotes nothing it cannot read.
    if (this.numbers.size === 0) {
      process.stdout.write(`${CAPTURE_SESSION_STARTED}\n`);
      this.startedAt = Date.now();
    }
    this.numbers.set(result, this.numbers.size + 1);
  }

  onTestEnd(_test: TestCase, result: TestResult): void {
    this.tests.push(result.status);
    // Only the first error says why a test ended: after any failure Playwright itself tries to write a note.
    if (REFUSED_WRITE_RE.test(result.errors[0]?.message ?? '')) this.run.write_refused = true;
  }

  onStepBegin(_test: TestCase, result: TestResult, step: TestStep): void {
    const mark = this.markFor(step);
    if (mark === null || this.marks.length >= MAX_MARKS) return;
    let inside: number | null = null;
    for (let parent = step.parent; parent && inside === null; parent = parent.parent) {
      const index = this.markOf.get(parent);
      if (index !== undefined && this.marks[index]!.kind === 'step') inside = index;
    }
    const startedAt = step.startTime.getTime();
    this.markOf.set(step, this.marks.length);
    this.marks.push({ ...mark, test: this.numbers.get(result) ?? 0, inside, started_at: startedAt, ended_at: startedAt });
  }

  onStepEnd(_test: TestCase, _result: TestResult, step: TestStep): void {
    const index = this.markOf.get(step);
    if (index !== undefined) this.marks[index]!.ended_at = step.startTime.getTime() + Math.max(0, step.duration);
  }

  private markFor(step: TestStep): Pick<RawMark, 'kind' | 'item_ids'> | null {
    if (step.category === 'pw:api') {
      return PASSIVE_RE.test(step.title) || within(step, 'expect') ? null : { kind: 'action', item_ids: [] };
    }
    if (step.category !== 'expect' && step.category !== 'test.step') return null;
    if (step.category === 'expect' && UNNAMED_CHECK_RE.test(step.title)) return null;
    const ids = [...new Set([...step.title.matchAll(ITEM_ID_RE)].map((match) => match[1]!))];
    return ids.length === 0 ? null : { kind: step.category === 'expect' ? 'expect' : 'step', item_ids: ids.slice(0, 20) };
  }

  /** A chunk is no line: it can hold several of them, and it can end anywhere, also inside a character. */
  onStdOut(chunk: string | Buffer): void {
    if (this.prefix === '') return;
    const text = typeof chunk === 'string' ? this.decoder.end() + chunk : this.decoder.write(chunk);
    for (const [index, part] of text.split('\n').entries()) {
      if (index > 0) this.endLine();
      this.pending += part;
      // What the spec printed itself is not kept; its start is enough to know it.
      if (!this.pending.startsWith(this.prefix)) this.pending = this.pending.slice(0, this.prefix.length);
    }
  }

  private endLine(): void {
    const line = this.pending;
    this.pending = '';
    if (this.prefix === '' || !line.startsWith(this.prefix)) return;
    try {
      this.take(JSON.parse(line.slice(this.prefix.length)) as WorkerLine);
    } catch {
      // Half a line says nothing about the session values, so the run is no profile.
      this.run.contexts_unreadable += 1;
    }
  }

  private take(line: WorkerLine): void {
    if (line.context === 'opened') {
      this.run.contexts_opened += 1;
    } else if (line.context === 'recorded') {
      const room = MAX_REQUESTS - this.run.requests.length;
      this.run.requests.push(...line.requests.slice(0, room));
      this.run.omitted += line.omitted + Math.max(0, line.requests.length - room);
      for (const value of line.session_values) this.sessionValues.add(value);
      this.run.contexts_recorded += 1;
    } else {
      this.run.contexts_unreadable += 1;
    }
  }

  onError(error: TestError): void {
    if (this.loadError === '') this.loadError = (error.message ?? 'unknown error').slice(0, MAX_ERROR_CHARS);
  }

  async onEnd(_result: FullResult): Promise<void> {
    this.endLine();
    const line: SpecRunLine = {
      value: {
        started_at: this.startedAt,
        ended_at: Date.now(),
        tests: this.tests,
        projects: this.projects,
        ...this.run,
        marks: this.marks,
      },
      session_values: [...this.sessionValues],
      load_error: this.numbers.size === 0 && !this.globalSetup ? this.loadError : '',
    };
    // A line of its own, also after a config that printed something without a line break.
    await new Promise<void>((resolve) => { process.stdout.write(`\n${this.prefix}${JSON.stringify(line)}\n`, () => resolve()); });
  }
}
