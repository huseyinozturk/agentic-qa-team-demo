// A watchable recording of a live batch. Off by default: it is written only when
// QA_SHOW_DIR names a folder. The panel's Watch page reads the same files while
// the batch runs (live) and afterwards (replay).
//
//   <QA_SHOW_DIR>/<id>/events.jsonl   one event a line, `t` = epoch milliseconds
//   <QA_SHOW_DIR>/<id>/frames/*.jpg   the screen, one file per change
//
// Events: batch-begin, case-begin, step, frame, case-end, batch-end. Nothing in
// the format is web-only. A recording is never a test result: a write that fails
// turns the recording off and the batch goes on.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';

export type ShowCase = { caseId: string; name: string; tags: string[] };

export class Show {
  readonly dir: string;
  private broken = false;

  constructor(dir: string) {
    this.dir = dir;
  }

  write(type: string, data: Record<string, unknown> = {}): void {
    if (this.broken) return;
    try {
      fs.appendFileSync(path.join(this.dir, 'events.jsonl'), JSON.stringify({ t: Date.now(), type, ...data }) + '\n');
    } catch (e) {
      this.broken = true;
      console.error(`warning: the recording stopped (${(e as Error).message})`);
    }
  }
}

// null when recording is off, or when the folder cannot be made.
export function startShow(label: string, platform: string, cases: ShowCase[]): Show | null {
  const base = (process.env.QA_SHOW_DIR ?? '').trim();
  if (!base) return null;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dir = path.join(path.resolve(base), `${stamp}-${crypto.randomBytes(2).toString('hex')}`);
  try {
    fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  } catch (e) {
    console.error(`warning: no recording (${(e as Error).message})`);
    return null;
  }
  const show = new Show(dir);
  show.write('batch-begin', { label, platform, pid: process.pid, source: process.env.QA_SHOW_SOURCE ?? 'team', cases });
  return show;
}

// A free port for the browser's screen feed, so two machines' worth of tools
// never collide on a fixed one. null: record the steps without the screen.
export function freePort(): Promise<number | null> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}
