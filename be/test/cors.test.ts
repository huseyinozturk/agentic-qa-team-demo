// CORS: the browser app runs on another port, so every response allows the
// browser origin and OPTIONS preflights answer 204 with methods and headers.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// rule 10: every temp folder is removed when the tests end, passed or failed
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'be-cors-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

test('CORS: preflight answers 204 with methods and headers; every response carries the allow-origin header', async () => {
  const dir = tmp();
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const child = spawn('node', ['be/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 'state') },
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) break;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const req = (method: string, p: string, headers: Record<string, string>) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
        });
        r.on('error', reject);
        r.end();
      });

    const pre = await req('OPTIONS', '/cart/items', {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type',
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], '*');
    const am = String(pre.headers['access-control-allow-methods']).toUpperCase();
    assert.ok(am.includes('POST') && am.includes('DELETE'), `allow-methods was ${am}`);
    const ah = String(pre.headers['access-control-allow-headers']).toLowerCase();
    assert.ok(ah.includes('authorization') && ah.includes('content-type'), `allow-headers was ${ah}`);

    const get = await req('GET', '/health', { Origin: 'http://localhost:5173' });
    assert.equal(get.status, 200);
    assert.equal(get.headers['access-control-allow-origin'], '*');
    const post = await req('POST', '/otp/request', { Origin: 'http://localhost:5173', 'content-type': 'application/json' });
    assert.equal(post.headers['access-control-allow-origin'], '*');
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', () => r(undefined)));
  }
});
