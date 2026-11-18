// Tests for web/src/flags.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadFlags, isFlagOn } from '../src/flags.ts';

test('loadFlags reads the flags through the api', async () => {
  const api = { getFlags: async () => ({ 'MODE-slow-search': true, 'BE-stale-price': false }) };
  const flags = await loadFlags(api);
  assert.equal(isFlagOn(flags, 'MODE-slow-search'), true);
  assert.equal(isFlagOn(flags, 'BE-stale-price'), false);
});

test('loadFlags returns {} when the backend cannot be reached (never throws)', async () => {
  const broken = { getFlags: async () => { throw new Error('unreachable'); } };
  assert.deepEqual(await loadFlags(broken), {});
});

test('isFlagOn: false for unknown ids and for off flags', () => {
  assert.equal(isFlagOn({ 'BE-stale-price': true }, 'no-such-flag'), false);
  assert.equal(isFlagOn({ 'BE-stale-price': false }, 'BE-stale-price'), false);
  assert.equal(isFlagOn({}, 'BE-stale-price'), false);
  assert.equal(isFlagOn({ 'BE-stale-price': true }, 'BE-stale-price'), true);
});
