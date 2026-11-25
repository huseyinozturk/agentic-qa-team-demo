// Tests for the payment-mode helpers in e2e/web/support.ts: the list matches the
// provider, a mode can be read and set, and withPaymentMode restores what it
// found. The provider runs on an ephemeral port; no real stack is touched.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPaymentService, MODES } from '../../integrations/payment/server.ts';
import { PAYMENT_MODES as LINT_PAYMENT_MODES } from '../src/weblint.ts';

type Support = typeof import('../../e2e/web/support.ts');
let server: Server;
let support: Support;

before(async () => {
  server = createPaymentService({ holdMs: 20, webhookDelayMs: 5, webhookUrl: '' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  // support.ts reads PAYMENT_URL when it is imported, so set it first.
  process.env.PAYMENT_URL = `http://127.0.0.1:${port}`;
  support = await import('../../e2e/web/support.ts');
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
});

test('PAYMENT_MODES matches the provider and the web lint list', () => {
  assert.deepEqual([...support.PAYMENT_MODES], MODES);
  assert.deepEqual([...LINT_PAYMENT_MODES], MODES);
});

test('getPaymentMode reads the mode, setPaymentMode sets it', async () => {
  await support.setPaymentMode('none');
  assert.equal(await support.getPaymentMode(), 'none');
  await support.setPaymentMode('decline');
  assert.equal(await support.getPaymentMode(), 'decline');
  await support.setPaymentMode('none');
});

test('withPaymentMode restores what it found after a throwing body, even when that was not none', async () => {
  await support.setPaymentMode('none');
  assert.equal(await support.withPaymentMode('decline', () => support.getPaymentMode()), 'decline');
  assert.equal(await support.getPaymentMode(), 'none');

  await support.setPaymentMode('timeout');
  try {
    await assert.rejects(
      support.withPaymentMode('decline', async () => {
        assert.equal(await support.getPaymentMode(), 'decline');
        throw new Error('body failed');
      }),
      /body failed/,
    );
    assert.equal(await support.getPaymentMode(), 'timeout');
  } finally {
    await support.setPaymentMode('none');
  }
});

test('an unknown mode is refused before any request and the error lists the valid names', async () => {
  await support.setPaymentMode('none');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    calls += 1;
    return realFetch(...args);
  }) as typeof fetch;
  try {
    await assert.rejects(
      support.setPaymentMode('approved'),
      (e: Error) => /unknown payment mode "approved"/.test(e.message) && MODES.every((m) => e.message.includes(m)),
    );
    await assert.rejects(support.withPaymentMode('ok', async () => {}), /unknown payment mode "ok"/);
    assert.equal(calls, 0, 'the guard must run before any HTTP request');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(await support.getPaymentMode(), 'none');
});
