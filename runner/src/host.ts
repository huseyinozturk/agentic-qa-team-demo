// Host metrics for a live run: CPU busy share, free memory, swap in use and
// free disk, sampled around each spec. The runner itself reads them (no agent
// command); a value that cannot be read is left at a neutral default rather
// than failing the run.
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import type { HostMetrics } from './lib.ts';

type CpuTimes = { busy: number; total: number };

export function cpuTimes(): CpuTimes {
  let busy = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    const all = t.user + t.nice + t.sys + t.idle + t.irq;
    busy += all - t.idle;
    total += all;
  }
  return { busy, total };
}

// the share of CPU time spent busy between two snapshots, in percent
export function cpuPct(before: CpuTimes, after: CpuTimes): number {
  const total = after.total - before.total;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((100 * (after.busy - before.busy)) / total)));
}

// swap in use, in GB with one decimal: macOS `sysctl vm.swapusage`, Linux /proc/meminfo
export function swapGb(): number {
  try {
    if (process.platform === 'darwin') {
      const r = spawnSync('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8', timeout: 2000 });
      const m = /used\s*=\s*([\d.]+)([MG])/.exec(r.stdout ?? '');
      if (m) return Math.round((Number(m[1]) / (m[2] === 'M' ? 1024 : 1)) * 10) / 10;
    } else if (fs.existsSync('/proc/meminfo')) {
      const t = fs.readFileSync('/proc/meminfo', 'utf8');
      const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(t)?.[1] ?? 0);
      return Math.round(((kb('SwapTotal') - kb('SwapFree')) / 1024 / 1024) * 10) / 10;
    }
  } catch {
    /* unknown: report no swap */
  }
  return 0;
}

export function diskFreeGb(dir: string): number {
  try {
    const s = fs.statfsSync(dir);
    return Math.round((s.bavail * s.bsize) / 1024 ** 3);
  } catch {
    return 0;
  }
}

// one spec's metrics: CPU busy share since `before`, and the current memory,
// swap and disk
export function sampleHost(before: CpuTimes, dir: string): HostMetrics {
  return {
    peakCpuPct: cpuPct(before, cpuTimes()),
    minFreeMemMb: Math.round(os.freemem() / 1024 / 1024),
    swapGb: swapGb(),
    diskFreeGb: diskFreeGb(dir),
  };
}

// a batch's metrics from its runs: the peak CPU, the lowest free memory, the
// highest swap and the lowest free disk; undefined when no run has any
export function batchHost(hosts: (HostMetrics | undefined)[]): HostMetrics | undefined {
  const hs = hosts.filter((h): h is HostMetrics => Boolean(h));
  if (!hs.length) return undefined;
  return {
    peakCpuPct: Math.max(...hs.map((h) => h.peakCpuPct)),
    minFreeMemMb: Math.min(...hs.map((h) => h.minFreeMemMb)),
    swapGb: Math.max(...hs.map((h) => h.swapGb)),
    diskFreeGb: Math.min(...hs.map((h) => h.diskFreeGb)),
  };
}
