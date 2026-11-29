// Tests for the shipping-mode helpers in e2e/web/support.ts: the list matches
// the carrier, a mode can be read and set, and withShippingMode restores what it
// found. The carrier runs on an ephemeral port; no real stack is touched.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createShippingService, MODES } from '../../integrations/shipping/server.ts';
import { SHIPPING_MODES as LINT_SHIPPING_MODES, SELLERS_MODES as LINT_SELLERS_MODES } from '../src/weblint.ts';
import { MODES as SELLERS } from '../../integrations/sellers/server.ts';

type Support = typeof import('../../e2e/web/support.ts');
let server: Server;
let support: Support;

before(async () => {
  server = createShippingService({ holdMs: 20 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  // support.ts reads SHIPPING_URL when it is imported, so set it first.
  process.env.SHIPPING_URL = `http://127.0.0.1:${port}`;
  support = await import('../../e2e/web/support.ts');
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
});

test('SELLERS_MODES matches the sellers service and the web lint list', () => {
  assert.deepEqual([...support.SELLERS_MODES], SELLERS);
  assert.deepEqual([...LINT_SELLERS_MODES], SELLERS);
});

test('SHIPPING_MODES matches the carrier and the web lint list', () => {
  assert.deepEqual([...support.SHIPPING_MODES], MODES);
  assert.deepEqual([...LINT_SHIPPING_MODES], MODES);
});

test('getShippingMode reads the mode, setShippingMode sets it', async () => {
  await support.setShippingMode('none');
  assert.equal(await support.getShippingMode(), 'none');
  await support.setShippingMode('lost-package');
  assert.equal(await support.getShippingMode(), 'lost-package');
  await support.setShippingMode('none');
});

test('withShippingMode restores what it found after a throwing body, even when that was not none', async () => {
  await support.setShippingMode('none');
  assert.equal(await support.withShippingMode('outage', () => support.getShippingMode()), 'outage');
  assert.equal(await support.getShippingMode(), 'none');

  await support.setShippingMode('lost-package');
  try {
    await assert.rejects(
      support.withShippingMode('outage', async () => {
        assert.equal(await support.getShippingMode(), 'outage');
        throw new Error('body failed');
      }),
      /body failed/,
    );
    assert.equal(await support.getShippingMode(), 'lost-package');
  } finally {
    await support.setShippingMode('none');
  }
});

test('an unknown mode is refused before any request and the error lists the valid names', async () => {
  await support.setShippingMode('none');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    calls += 1;
    return realFetch(...args);
  }) as typeof fetch;
  try {
    await assert.rejects(
      support.setShippingMode('delivered'),
      (e: Error) => /unknown shipping mode "delivered"/.test(e.message) && MODES.every((m) => e.message.includes(m)),
    );
    await assert.rejects(support.withShippingMode('ok', async () => {}), /unknown shipping mode "ok"/);
    assert.equal(calls, 0, 'the guard must run before any HTTP request');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(await support.getShippingMode(), 'none');
});
