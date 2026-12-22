// A Playwright reporter for the watchable recording (see show.ts). webrun.ts adds
// it only while recording. It writes each step, and the screen: it connects to
// the test's own browser and only looks (Page.startScreencast), so no spec
// changes and no test is slowed down on purpose. Every failure in here is
// swallowed: a recording must never change a result.
import fs from 'node:fs';
import path from 'node:path';

type Step = { category: string; title: string; location?: { file: string; line: number } };
type Message = {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: { targetInfo?: { targetId: string; type: string }; sessionId?: string; data?: string };
  result?: { data?: string };
};

const run = process.env.QA_SHOW_RUN ?? '';
const port = process.env.QA_SHOW_PORT ?? '';
const caseId = (process.env.QA_SHOW_CASE ?? 'case').replace(/[^A-Za-z0-9-]/g, '-');
const CATEGORIES = ['pw:api', 'expect', 'test.step'];
// browser plumbing is not something a viewer needs to see
const PLUMBING = /^(Launch browser|Create context|Create page|Close context|Close browser|Close page|Screenshot)/;

export default class ShowReporter {
  private ws: WebSocket | null = null;
  private stopped = false;
  private id = 0;
  private frames = 0;
  private snapshots = new Set<number>();
  private sources = new Map<string, string[]>();

  printsToStdio(): boolean {
    return false;
  }

  onBegin(): void {
    if (run && port) void this.connect();
  }

  onStepBegin(_test: unknown, _result: unknown, step: Step): void {
    if (!CATEGORIES.includes(step.category) || PLUMBING.test(step.title)) return;
    const code = this.sourceLine(step.location);
    // "Click" alone does not say what: take the element from the spec's line
    const target = /getByTestId\(\s*(['"`])(.+?)\1/.exec(code)?.[2] ?? null;
    this.write({ type: 'step', caseId, kind: step.category, title: step.title.slice(0, 300), target, code });
  }

  private sourceLine(at: Step['location']): string {
    if (!at) return '';
    try {
      if (!this.sources.has(at.file)) this.sources.set(at.file, fs.readFileSync(at.file, 'utf8').split('\n'));
      return (this.sources.get(at.file)?.[at.line - 1] ?? '').trim().slice(0, 200);
    } catch {
      return '';
    }
  }

  onEnd(): void {
    this.stopped = true;
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }

  private write(event: Record<string, unknown>): void {
    if (!run) return;
    try {
      fs.appendFileSync(path.join(run, 'events.jsonl'), JSON.stringify({ t: Date.now(), ...event }) + '\n');
    } catch {
      /* never a test failure */
    }
  }

  // The browser starts after the reporter, and a spec without a page never
  // starts one: try until it answers or the test run ends.
  private async connect(): Promise<void> {
    while (!this.stopped && !this.ws) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) });
        const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl: string };
        if (this.stopped) return;
        this.open(new WebSocket(webSocketDebuggerUrl));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  private recordFrame(base64Jpeg: string): void {
    this.frames += 1;
    const file = `${caseId}-${String(this.frames).padStart(4, '0')}.jpg`;
    fs.writeFileSync(path.join(run, 'frames', file), Buffer.from(base64Jpeg, 'base64'));
    this.write({ type: 'frame', caseId, file });
  }

  private open(ws: WebSocket): void {
    this.ws = ws;
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): number => {
      const id = ++this.id;
      try {
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch {
        /* the browser went away */
      }
      return id;
    };
    ws.onopen = () => send('Target.setDiscoverTargets', { discover: true });
    ws.onerror = () => {};
    // after a failed test Playwright starts a new browser on the same port
    ws.onclose = () => {
      this.ws = null;
      if (!this.stopped) void this.connect();
    };
    ws.onmessage = (event) => {
      try {
        const m = JSON.parse(String(event.data)) as Message;
        if (m.method === 'Target.targetCreated' && m.params?.targetInfo?.type === 'page') {
          send('Target.attachToTarget', { targetId: m.params.targetInfo.targetId, flatten: true });
        } else if (m.method === 'Target.attachedToTarget') {
          send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 720 }, m.params?.sessionId);
          // Capture one immediate frame so fast or static pages still produce a picture
          // even if Chromium closes before startScreencast emits a compositor delta.
          const snapId = send('Page.captureScreenshot', { format: 'jpeg', quality: 70 }, m.params?.sessionId);
          this.snapshots.add(snapId);
        } else if (m.method === 'Page.screencastFrame' && m.params?.data) {
          send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, m.sessionId);
          this.recordFrame(m.params.data);
        } else if (m.id !== undefined && this.snapshots.has(m.id)) {
          this.snapshots.delete(m.id);
          if (m.result?.data && this.frames === 0) this.recordFrame(m.result.data);
        }
      } catch {
        /* never a test failure */
      }
    };
  }
}
