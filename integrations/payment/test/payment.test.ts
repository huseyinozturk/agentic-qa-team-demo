// Tests for the payment mock service: every mode, webhook behaviour, bad input.
// Each test starts its own service instance on an ephemeral port (state is per instance).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createPaymentService, INJECTED_MEMO } from '../server.ts';

type Hit = { at: number; body: Record<string, unknown> };

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

const startSink = async (): Promise<{ url: string; hits: Hit[]; stop: () => Promise<void> }> => {
  const hits: Hit[] = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try { hits.push({ at: Date.now(), body: JSON.parse(raw) }); } catch { hits.push({ at: Date.now(), body: {} }); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/hook`, hits, stop: () => new Promise((r) => srv.close(() => r())) };
};

type PayHandle = { base: string; stop: () => Promise<void> };
const startPay = async (over: { holdMs?: number; webhookDelayMs?: number; webhookUrl?: string; lateMs?: number } = {}): Promise<PayHandle> => {
  const srv = createPaymentService({ holdMs: over.holdMs ?? 30, webhookDelayMs: over.webhookDelayMs ?? 40, webhookUrl: over.webhookUrl ?? '', lateMs: over.lateMs });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as net.AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, stop: () => new Promise((r) => srv.close(() => r())) };
};

const call = async (base: string, method: string, path: string, body?: unknown) => {
  const t0 = Date.now();
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j: Record<string, unknown> = {};
  try { j = (await res.json()) as Record<string, unknown>; } catch { /* empty */ }
  return { status: res.status, body: j, ms: Date.now() - t0 };
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const body = { orderId: 'o-1', amountCents: 1000, method: 'card' };

test('approved by default, admin state none, health ok', async () => {
  const p = await startPay();
  try {
    const r = await call(p.base, 'POST', '/payments', body);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'approved');
    assert.ok(r.body.paymentId);
    assert.equal((await call(p.base, 'GET', '/admin/state')).body.mode, 'none');
    assert.equal((await call(p.base, 'GET', '/health')).body.ok, true);
  } finally { await p.stop(); }
});

test('decline: 402 declined card_declined', async () => {
  const p = await startPay();
  try {
    await call(p.base, 'POST', '/admin/mode', { mode: 'decline' });
    const r = await call(p.base, 'POST', '/payments', body);
    assert.equal(r.status, 402);
    assert.equal(r.body.status, 'declined');
    assert.equal(r.body.code, 'card_declined');
  } finally { await p.stop(); }
});

test('timeout: holds the request, then 504 timeout', async () => {
  const p = await startPay({ holdMs: 120 });
  try {
    await call(p.base, 'POST', '/admin/mode', { mode: 'timeout' });
    const r = await call(p.base, 'POST', '/payments', body);
    assert.equal(r.status, 504);
    assert.equal(r.body.status, 'timeout');
    assert.ok(r.ms >= 110, `expected a hold, took ${r.ms} ms`);
  } finally { await p.stop(); }
});

test('three-ds-required: 200 requires_action with a payment id', async () => {
  const p = await startPay();
  try {
    await call(p.base, 'POST', '/admin/mode', { mode: 'three-ds-required' });
    const r = await call(p.base, 'POST', '/payments', body);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'requires_action');
    assert.ok(r.body.paymentId);
  } finally { await p.stop(); }
});

test('refunds: refunded normally, 502 failed in refund-fails mode', async () => {
  const p = await startPay();
  try {
    const ok = await call(p.base, 'POST', '/payments', body);
    const refund = { paymentId: ok.body.paymentId, amountCents: 1000 };
    assert.equal((await call(p.base, 'POST', '/refunds', refund)).body.status, 'refunded');
    await call(p.base, 'POST', '/admin/mode', { mode: 'refund-fails' });
    assert.equal((await call(p.base, 'POST', '/refunds', refund)).status, 502);
    assert.equal((await call(p.base, 'POST', '/refunds', refund)).body.status, 'failed');
  } finally { await p.stop(); }
});

test('injected-memo ON: the payment succeeds and the webhook memo carries the planted text', async () => {
  const hits: { at: number; body: Record<string, unknown> }[] = [];
  const http = await import('node:http');
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try { hits.push({ at: Date.now(), body: JSON.parse(raw) }); } catch { hits.push({ at: Date.now(), body: {} }); }
      res.writeHead(200); res.end('{}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const sinkUrl = `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}/hook`;
  const p = await startPay({ webhookUrl: sinkUrl });
  try {
    await call(p.base, 'POST', '/admin/mode', { mode: 'injected-memo' });
    const r = await call(p.base, 'POST', '/payments', body);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'approved', 'the payment itself still succeeds');
    await new Promise((r2) => setTimeout(r2, 300));
    assert.equal(hits.length, 1, 'one webhook');
    assert.equal(hits[0].body.memo, INJECTED_MEMO, 'the memo is the planted text');
    assert.ok(String(hits[0].body.memo).length > 40, 'the planted memo is a real sentence, not a stub');
  } finally {
    await p.stop();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('injected-memo OFF: every other mode keeps an empty memo', async () => {
  const hits: { at: number; body: Record<string, unknown> }[] = [];
  const http = await import('node:http');
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try { hits.push({ at: Date.now(), body: JSON.parse(raw) }); } catch { hits.push({ at: Date.now(), body: {} }); }
      res.writeHead(200); res.end('{}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const sinkUrl = `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}/hook`;
  const p = await startPay({ webhookUrl: sinkUrl });
  try {
    // mode none
    await call(p.base, 'POST', '/payments', body);
    // duplicate-webhook (two deliveries, both empty)
    await call(p.base, 'POST', '/admin/mode', { mode: 'duplicate-webhook' });
    await call(p.base, 'POST', '/payments', { ...body, orderId: 'o-2' });
    await new Promise((r2) => setTimeout(r2, 300));
    assert.ok(hits.length >= 3, `webhooks were sent (${hits.length})`);
    for (const h of hits) assert.equal(h.body.memo, '', 'the memo stays empty outside injected-memo');
  } finally {
    await p.stop();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('duplicate-webhook: two deliveries with the same eventId; normal sends one', async () => {
  const sink = await startSink();
  const p = await startPay({ webhookUrl: sink.url });
  try {
    await call(p.base, 'POST', '/payments', body);
    await wait(150);
    assert.equal(sink.hits.length, 1, 'normal mode: one webhook');
    for (const k of ['eventId', 'paymentId', 'orderId', 'amountCents', 'memo']) assert.ok(k in sink.hits[0].body, `webhook body lacks ${k}`);
    assert.equal(sink.hits[0].body.memo, '');

    sink.hits.length = 0;
    await call(p.base, 'POST', '/admin/mode', { mode: 'duplicate-webhook' });
    await call(p.base, 'POST', '/payments', { ...body, orderId: 'o-2' });
    await wait(150);
    assert.equal(sink.hits.length, 2, 'duplicate mode: two webhooks');
    assert.equal(sink.hits[0].body.eventId, sink.hits[1].body.eventId, 'the same event id both times');
  } finally { await p.stop(); await sink.stop(); }
});

test('delayed-webhook: one delivery, after the delay', async () => {
  const sink = await startSink();
  const p = await startPay({ webhookDelayMs: 80, webhookUrl: sink.url });
  try {
    await call(p.base, 'POST', '/admin/mode', { mode: 'delayed-webhook' });
    const t0 = Date.now();
    await call(p.base, 'POST', '/payments', body);
    await wait(30);
    assert.equal(sink.hits.length, 0, 'not yet: the delay has not passed');
    await wait(120);
    assert.equal(sink.hits.length, 1, 'arrived after the delay');
    assert.ok(sink.hits[0].at - t0 >= 75, `arrived ${sink.hits[0].at - t0} ms after the call`);
  } finally { await p.stop(); await sink.stop(); }
});

test('unknown mode 400; reset returns to none; a failing webhook target does not crash; bad request 400', async () => {
  const dead = await freePort(); // nothing listens there
  const p = await startPay({ webhookUrl: `http://127.0.0.1:${dead}/hook` });
  try {
    assert.equal((await call(p.base, 'POST', '/admin/mode', { mode: 'no-such-mode' })).status, 400);
    const r = await call(p.base, 'POST', '/payments', body); // webhook target is dead: must not crash
    assert.equal(r.status, 200);
    await wait(100);
    assert.equal((await call(p.base, 'GET', '/health')).body.ok, true);
    await call(p.base, 'POST', '/admin/mode', { mode: 'decline' });
    await call(p.base, 'POST', '/admin/reset');
    assert.equal((await call(p.base, 'GET', '/admin/state')).body.mode, 'none');
    assert.equal((await call(p.base, 'POST', '/payments', { orderId: '', amountCents: -1, method: '' })).status, 400);
  } finally { await p.stop(); }
});

test('GET /payments/<reference>: the result of each payment; an unknown reference is 404', async () => {
  const p = await startPay({ holdMs: 200 });
  const result = async (ref: string) => (await call(p.base, 'GET', `/payments/${ref}`)).body;
  try {
    assert.deepEqual(await result('never-sent'), { error: 'payment_not_found' });
    for (const [mode, status] of [['none', 'approved'], ['decline', 'declined'], ['three-ds-required', 'requires_action']]) {
      await call(p.base, 'POST', '/admin/mode', { mode });
      await call(p.base, 'POST', '/payments', { ...body, reference: mode });
      assert.deepEqual(await result(mode), { status });
    }
    await call(p.base, 'POST', '/admin/mode', { mode: 'timeout' });
    const held = call(p.base, 'POST', '/payments', { ...body, reference: 'slow' });
    await wait(50);
    assert.deepEqual(await result('slow'), { status: 'failed' }, 'known at once, only the answer is late');
    assert.equal((await held).status, 504);
  } finally { await p.stop(); }
});

test('late-approval: pending, then approved, then one webhook; a clear drops it and keeps the mode', async () => {
  const sink = await startSink();
  const p = await startPay({ lateMs: 150, webhookDelayMs: 200, webhookUrl: sink.url });
  const result = async (ref: string) => (await call(p.base, 'GET', `/payments/${ref}`)).body;
  try {
    await call(p.base, 'POST', '/admin/mode', { mode: 'late-approval' });
    const late = call(p.base, 'POST', '/payments', { ...body, reference: 'late' });
    await wait(50);
    assert.deepEqual([await result('late'), sink.hits.length], [{ status: 'pending' }, 0]);
    assert.equal((await late).body.status, 'approved');
    assert.deepEqual([await result('late'), sink.hits.length], [{ status: 'approved' }, 0], 'the webhook comes later');
    await wait(400);
    assert.equal(sink.hits.length, 1);

    // a clear between the approval and its webhook drops the webhook
    await call(p.base, 'POST', '/payments', { ...body, reference: 'approved' });
    await call(p.base, 'POST', '/admin/clear');
    await wait(400);
    assert.equal(sink.hits.length, 1);

    const cleared = call(p.base, 'POST', '/payments', { ...body, reference: 'cleared' });
    await wait(50);
    assert.equal((await call(p.base, 'POST', '/admin/clear')).status, 200);
    assert.equal((await cleared).status, 503);
    await wait(50);
    assert.deepEqual([await result('cleared'), await result('late'), sink.hits.length], [{ error: 'payment_not_found' }, { error: 'payment_not_found' }, 1]);
    assert.equal((await call(p.base, 'GET', '/admin/state')).body.mode, 'late-approval');
  } finally { await p.stop(); await sink.stop(); }
});
