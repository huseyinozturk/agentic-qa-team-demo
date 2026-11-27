// Host metrics for a live run: the CPU share between two snapshots, a real
// sample of this machine, and the batch aggregate the nightly report shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { cpuPct, cpuTimes, sampleHost, batchHost } from '../src/host.ts';

test('cpuPct is the busy share between two snapshots, clamped to 0..100', () => {
  assert.equal(cpuPct({ busy: 100, total: 1000 }, { busy: 350, total: 1500 }), 50);
  assert.equal(cpuPct({ busy: 0, total: 0 }, { busy: 0, total: 0 }), 0);
  assert.equal(cpuPct({ busy: 0, total: 100 }, { busy: 500, total: 200 }), 100);
});

test('a sample of this machine has plausible values', () => {
  const h = sampleHost(cpuTimes(), os.tmpdir());
  assert.ok(h.peakCpuPct >= 0 && h.peakCpuPct <= 100, String(h.peakCpuPct));
  assert.ok(h.minFreeMemMb > 0, String(h.minFreeMemMb));
  assert.ok(h.swapGb >= 0, String(h.swapGb));
  assert.ok(h.diskFreeGb > 0, String(h.diskFreeGb));
});

test('the batch aggregate: peak CPU, lowest memory, highest swap, lowest disk', () => {
  assert.equal(batchHost([undefined, undefined]), undefined);
  assert.deepEqual(
    batchHost([
      { peakCpuPct: 40, minFreeMemMb: 3000, swapGb: 1.5, diskFreeGb: 80 },
      undefined,
      { peakCpuPct: 75, minFreeMemMb: 2500, swapGb: 0.5, diskFreeGb: 79 },
    ]),
    { peakCpuPct: 75, minFreeMemMb: 2500, swapGb: 1.5, diskFreeGb: 79 },
  );
});
