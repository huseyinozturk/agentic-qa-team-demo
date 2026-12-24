// A performance profile and a load run as Markdown (real, Phases 4a and 4c of
// docs/adr/startup-onboarding-roadmap.md). Pure. Everything it shows comes from
// the cleaned profile or from the numbers of a run; `cell` only keeps a text inside
// its table cell.
import type { InventoryRow, PerfLoadRun, PerfProfile } from './types.ts';

const MAX_ROWS = 100;
const MAX_LISTED_CALLS = 12;

function cell(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/[\\|`*_<>[\]]/g, '\\$&').trim() || '-';
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function more(shown: number, total: number): string[] {
  return total > shown ? ['', `${total - shown} more in the JSON profile.`] : [];
}

function inventoryLine(row: InventoryRow): string {
  const statuses = Object.entries(row.status_classes).map(([name, count]) => `${name}: ${count}`).join(', ');
  const times = row.duration_ms === null ? '-' : `${row.duration_ms.min} / ${row.duration_ms.p95} / ${row.duration_ms.max}`;
  const where = row.surface === 'other' ? ` (${row.host ?? 'other host'})` : '';
  return `| ${cell(row.route ?? '-')} | ${cell(row.item_id ?? '-')} | ${row.method} | ${cell(`${row.path_template}${where}`)} | ${row.count} | ${statuses} | ${times} | ${formatBytes(row.transfer_bytes)} |`;
}

export function renderPerfProfileMarkdown(profile: PerfProfile): string {
  const { journey, totals, attribution } = profile;
  const lines = [
    `# Performance profile: ${cell(journey.id)}`,
    '',
    '**Observed only.** This profile is advice. It proves no requirement, changes no test result and is no load test.',
    '',
    '| Journey | Value |',
    '| --- | --- |',
    `| Mode | ${journey.mode} |`,
    ...(journey.spec ? [`| Spec | ${cell(journey.spec.path)} (${journey.spec.outcome === 'passed' ? 'passed' : 'did not pass'}) |`] : []),
    `| Actor | ${cell(journey.actor)} |`,
    `| Target | ${cell(journey.web_url)}${journey.api_url === null ? '' : `, API ${cell(journey.api_url)}`} |`,
    `| Captured at | ${journey.captured_at} |`,
    `| Complete | ${journey.complete ? 'yes' : 'no'} |`,
    `| Duration | ${totals.duration_ms} ms |`,
    `| Calls | ${totals.requests}${totals.blocked > 0 ? ` (${totals.blocked} refused by the capture)` : ''} |`,
    `| Transferred | ${formatBytes(totals.transfer_bytes)}${totals.unknown_sizes > 0 ? ` (size of ${totals.unknown_sizes} call(s) unknown)` : ''} |`,
    `| Calls with a check item | ${attribution.attributed} |`,
    `| Calls without one | ${attribution.unattributed} |`,
    '',
  ];
  if (profile.warnings.length > 0) lines.push('## Warnings', '', ...profile.warnings.map((warning) => `- ${cell(warning)}`), '');

  lines.push('## Findings (advice)', '');
  if (profile.findings.length === 0) lines.push('None of the rules matched.');
  else {
    lines.push('| Kind | Route | Check item | What was seen | Calls in the trace |', '| --- | --- | --- | --- | --- |');
    for (const item of profile.findings.slice(0, MAX_ROWS)) {
      const calls = item.requests.slice(0, MAX_LISTED_CALLS).map((seq) => `#${seq}`).join(', ');
      lines.push(`| ${item.kind} | ${cell(item.route ?? '-')} | ${cell(item.item_id ?? '-')} | ${cell(item.message)} | ${calls}${item.requests.length > MAX_LISTED_CALLS ? ', ...' : ''} |`);
    }
    lines.push(...more(MAX_ROWS, profile.findings.length));
  }
  lines.push('', '## How to read this', '', ...profile.caveats.map((caveat) => `- ${caveat.text}`), '');

  if (journey.visits.length > 0) {
    lines.push('## Routes opened', '', '| Route | Result | HTTP status | Shown route | Duration (ms) |', '| --- | --- | --- | --- | --- |');
    for (const visit of journey.visits) {
      lines.push(`| ${cell(visit.route)} | ${visit.outcome}${visit.tried_to_leave ? ', tried to open another page' : ''} | ${visit.status ?? '-'} | ${cell(visit.shown_route ?? '-')} | ${visit.duration_ms} |`);
    }
    lines.push('');
  }

  lines.push('## Documents and data calls', '');
  if (profile.inventory.length === 0) lines.push('None.');
  else {
    lines.push('| Route | Check item | Method | Path | Count | Status | min / p95 / max (ms) | Transferred |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    lines.push(...profile.inventory.slice(0, MAX_ROWS).map(inventoryLine), ...more(MAX_ROWS, profile.inventory.length));
  }
  if (profile.assets.length > 0) {
    lines.push('', '## Files the pages loaded', '', '| Type | Count | Transferred |', '| --- | --- | --- |');
    lines.push(...profile.assets.map((row) => `| ${row.resource_type} | ${row.count} | ${formatBytes(row.transfer_bytes)} |`));
  }
  return `${lines.join('\n')}\n`;
}

const percent = (rate: number): string => `${Math.round(rate * 10_000) / 100} %`;

/** The numbers of a load run, one row each: for the Markdown and for the command line. */
export function loadRunRows({ metrics }: PerfLoadRun): Array<[string, string]> {
  const { failed_requests: failed, checks, latency_ms: latency } = metrics;
  return [
    ['Journeys completed', String(metrics.iterations)],
    ['Requests', `${metrics.requests} in ${metrics.duration_s} s (${metrics.effective_rps} per second)`],
    ['Most virtual users', String(metrics.max_vus)],
    ['Answers with HTTP 400 or higher, or none', failed === null ? '-' : `${failed.count} (${percent(failed.rate)})`],
    ['Checks against the recording', checks === null ? '-' : `${checks.passed} of ${checks.passed + checks.failed} passed (${percent(checks.rate)})`],
    ['Latency min / avg / med (ms)', latency === null ? '-' : `${latency.min} / ${latency.avg} / ${latency.med}`],
    ['Latency p90 / p95 / max (ms)', latency === null ? '-' : `${latency.p90} / ${latency.p95} / ${latency.max}`],
    ['Threshold (every check passes)', metrics.thresholds.replace('_', ' ')],
  ];
}

export function renderPerfRunMarkdown(run: PerfLoadRun): string {
  const caps = ({ vus, duration_s: duration, rps }: PerfLoadRun['caps']): string => `${vus} virtual user(s), ${duration} s, ${rps} request(s) per second`;
  const rows = (entries: ReadonlyArray<readonly [string, string]>): string[] => entries.map(([name, value]) => `| ${name} | ${value} |`);
  return `${[
    `# Load run: ${cell(run.journey)}`,
    '',
    '**Observed only.** A small smoke run. It proves no requirement, changes no test result and is no capacity test.',
    '',
    '| Run | Value |',
    '| --- | --- |',
    ...rows([
      ['Id', cell(run.run_id)],
      ['Result', run.status === 'completed' ? 'completed' : '**failed**'],
      ['Approval', `${cell(run.approval_id)} by ${cell(run.approved_by)}`],
      ['Target', cell(run.target_hosts.join(', '))],
      ['Script SHA-256', run.script_sha256],
      ['Started at', run.started_at],
      ['Caps of this run', caps(run.caps)],
      ['Caps of the approval', caps(run.approved_caps)],
      ['Parallel calls of one user to one host', `at most ${run.batch_per_host}`],
      ['k6', `${cell(run.k6_version)}, exit code ${run.k6_exit_code} (no verdict by itself)`],
    ]),
    '',
    ...(run.problems.length === 0 ? [] : ['## Problems', '', ...run.problems.map((problem) => `- ${cell(problem)}`), '']),
    '## Numbers',
    '',
    '| Measured | Value |',
    '| --- | --- |',
    ...rows(loadRunRows(run)),
    '',
    '## How to read this',
    '',
    ...run.caveats.map((caveat) => `- ${caveat}`),
  ].join('\n')}\n`;
}
