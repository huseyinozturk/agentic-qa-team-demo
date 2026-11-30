// Shared helpers for the phase gates. The gates are OWNER-ONLY: do not edit anything under gates/.
import { spawnSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const FIX = path.join(ROOT, 'gates/fixtures');

// Every folder made here is removed when the test process exits (no leftovers in the temp folder).
const madeTmp: string[] = [];
process.on('exit', () => { for (const d of madeTmp) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
export const tmpdir = (prefix = 'gate-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); madeTmp.push(d); return d; };

export function node(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
export const control = (args: string[], env: Record<string, string> = {}) => node(['control/cli.ts', ...args], env);

export async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

export type Json = Record<string, any>;
export async function call(method: string, url: string, body?: unknown, token?: string): Promise<{ status: number; body: Json; ms: number }> {
  const t0 = Date.now();
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: Json = {};
  try { parsed = (await res.json()) as Json; } catch { /* empty body */ }
  return { status: res.status, body: parsed, ms: Date.now() - t0 };
}

export type Server = { port: number; base: string; stop: () => Promise<void>; log: () => string };
export async function startServer(script: string, env: Record<string, string>, port?: number): Promise<Server> {
  const p = port ?? (await freePort());
  let out = '';
  const child: ChildProcess = spawn('node', [script], { cwd: ROOT, env: { ...process.env, ...env, PORT: String(p) } });
  child.stdout?.on('data', (d) => (out += d));
  child.stderr?.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${p}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try { const r = await fetch(`${base}/health`); if (r.ok) break; } catch { /* not up yet */ }
    if (child.exitCode !== null) throw new Error(`${script} exited early:\n${out}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  if (Date.now() >= deadline) { child.kill(); throw new Error(`${script} did not answer GET /health within 20 s:\n${out}`); }
  return { port: p, base, log: () => out, stop: () => new Promise((r) => { child.once('exit', () => r()); child.kill(); }) };
}

export async function login(base: string, email = 'gate@example.test'): Promise<string> {
  await call('POST', `${base}/otp/request`, { email });
  const mail = await call('GET', `${base}/admin/mailbox?email=${encodeURIComponent(email)}`);
  const v = await call('POST', `${base}/otp/verify`, { email, code: mail.body.items[0].code });
  if (!v.body.token) throw new Error(`login failed: ${JSON.stringify(v.body)}`);
  return v.body.token as string;
}

// a tiny HTTP sink that records every request body (used to watch webhooks)
export async function startSink(): Promise<{ url: string; hits: { at: number; body: Json }[]; stop: () => Promise<void> }> {
  const http = await import('node:http');
  const hits: { at: number; body: Json }[] = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => { try { hits.push({ at: Date.now(), body: JSON.parse(raw) }); } catch { hits.push({ at: Date.now(), body: {} }); } res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/hook`, hits, stop: () => new Promise((r) => srv.close(() => r())) };
}
