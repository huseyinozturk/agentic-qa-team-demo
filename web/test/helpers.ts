// Shared helper for the web tests: start the real backend (and a payment service
// instance) on free ports, like gates/lib.ts does, but written small for this folder.
import { after } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// rule 10: every temp folder is removed when the tests end, passed or failed
const tmpDirs: string[] = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

export const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

export const tmpdir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'web-test-')); tmpDirs.push(d); return d; };

export type Backend = { base: string; port: number; stop: () => Promise<void> };

export async function startBackend(extra: Record<string, string> = {}): Promise<Backend> {
  const dir = tmpdir();
  const port = await freePort();
  const child = spawn('node', ['be/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 'state'), ...extra },
  });
  let out = '';
  child.stdout?.on('data', (d) => (out += d));
  child.stderr?.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) break;
    } catch {
      // not up yet
    }
    if (child.exitCode !== null) throw new Error(`be/server.ts exited early:\n${out}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    base,
    port,
    stop: () => new Promise((resolve) => { child.once('exit', () => resolve()); child.kill(); }),
  };
}

// Point the backend's checkout at a live payment service (approved mode).
export async function wirePayment(be: Backend, paymentUrl: string): Promise<void> {
  const res = await fetch(`${be.base}/admin/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paymentUrl, paymentClientTimeoutMs: 500 }),
  });
  if (!res.ok) throw new Error(`admin/config failed: ${res.status}`);
}
