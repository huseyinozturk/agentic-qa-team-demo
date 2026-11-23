// The per-role usage and cost report, from what claude reported per call
// (docs/qa-team/cost.tsv - both header forms). No estimating, no price table
// lookups for live rows.
//   node scripts/cost-report.ts [--tsv <file>] [--json]
// "basis" names what the usd means: billed (an API key was used), api_equivalent
// (a subscription login was used: nothing is billed per token, the usage counts
// against the plan limits), or mixed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
let tsvFlag: string | undefined;
let asJson = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--tsv') {
    if (!args[i + 1]) {
      console.error('usage: node scripts/cost-report.ts [--tsv <file>] [--json]');
      process.exit(2);
    }
    tsvFlag = args[i + 1];
    i += 1;
  } else if (args[i] === '--json') asJson = true;
  else {
    console.error(`unknown argument: ${args[i]}\nusage: node scripts/cost-report.ts [--tsv <file>] [--json]`);
    process.exit(2);
  }
}

const file = tsvFlag ? path.resolve(tsvFlag) : path.join(ROOT, 'docs', 'qa-team', 'cost.tsv');

if (!fs.existsSync(file)) {
  console.error(`no cost log at ${file} (run the agents first)`);
  process.exit(1);
}

const raw = fs.readFileSync(file, 'utf8').split('\n');
while (raw.length && raw[raw.length - 1].trim() === '') raw.pop();
const head = (raw.shift() ?? '').split('\t');
const col = (r: string[], n: string): string => {
  const i = head.indexOf(n);
  return i >= 0 ? (r[i] ?? '') : '';
};
const num = (v: string): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0; // an empty or missing cell counts as 0
};

type Role = {
  runs: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  usd: number;
  duration_ms: number;
  turns: number;
};
const empty = (): Role => ({ runs: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, usd: 0, duration_ms: 0, turns: 0 });
const roles = new Map<string, Role>();
const roleModels = new Map<string, Set<string>>();
const total = empty();
const totalModels = new Set<string>();
let sawSubscription = false;
let sawApi = false; // an explicit api row, or an old row without an auth cell

for (const line of raw) {
  if (!line.trim()) continue;
  const r = line.split('\t');
  const role = col(r, 'role') || '(no role)';
  const auth = col(r, 'auth').trim();
  if (auth === 'subscription') sawSubscription = true;
  else sawApi = true; // 'api' or an old row without the cell
  const agg = roles.get(role) ?? empty();
  const row: Role = {
    runs: 1,
    input_tokens: num(col(r, 'input_tokens')),
    output_tokens: num(col(r, 'output_tokens')),
    cache_read_tokens: num(col(r, 'cache_read_tokens')),
    cache_creation_tokens: num(col(r, 'cache_creation_tokens')),
    usd: num(col(r, 'usd')),
    duration_ms: num(col(r, 'duration_ms')),
    turns: num(col(r, 'turns')),
  };
  for (const k of Object.keys(row) as (keyof Role)[]) {
    agg[k] += row[k];
    total[k] += row[k];
  }
  roles.set(role, agg);
  const model = col(r, 'model').trim();
  if (model) {
    if (!roleModels.has(role)) roleModels.set(role, new Set());
    roleModels.get(role)!.add(model);
    totalModels.add(model);
  }
}

const basis = sawSubscription && sawApi ? 'mixed' : sawSubscription ? 'api-equivalent' : 'billed';
const note =
  basis === 'billed'
    ? 'billed (an API key was used: that is what is billed, at API prices)'
    : basis === 'api-equivalent'
      ? 'api-equivalent (nothing is billed per token, the usage counts against the plan limits)'
      : 'mixed (some rows billed, some api-equivalent)';

const rounded = (n: number): number => Number(n.toFixed(4));

if (asJson) {
  const shape = (r: Role) => ({
    runs: r.runs,
    input_tokens: r.input_tokens,
    output_tokens: r.output_tokens,
    cache_read_tokens: r.cache_read_tokens,
    cache_creation_tokens: r.cache_creation_tokens,
    usd: rounded(r.usd),
    duration_ms: r.duration_ms,
    turns: r.turns,
  });
  const out = {
    basis,
    models: Object.fromEntries([...roleModels.entries()].sort().map(([role, set]) => [role, [...set].sort()])),
    roles: Object.fromEntries([...roles.entries()].sort().map(([role, r]) => [role, shape(r)])),
    total: shape(total),
  };
  console.log(JSON.stringify(out, null, 2));
} else {
  const line = (name: string, r: Role, models: string[]) =>
    `${name.padEnd(21)} ${String(r.runs).padStart(4)} ${String(r.input_tokens).padStart(9)} ${String(r.output_tokens).padStart(8)} ` +
    `${String(r.cache_read_tokens).padStart(12)} ${String(r.cache_creation_tokens).padStart(12)} ${(r.duration_ms / 60000).toFixed(1).padStart(7)} ${String(r.turns).padStart(5)} ${r.usd.toFixed(2).padStart(7)}  ${models.join(',')}`;
  console.log(`cost per role - basis: ${note}`);
  console.log(`role                   runs    tokens_in  tokens_out   cache_read  cache_creation  minutes  turns     usd  models`);
  for (const [role, r] of [...roles.entries()].sort()) console.log(line(role, r, [...(roleModels.get(role) ?? new Set())].sort()));
  console.log(line('total', total, [...totalModels].sort()));
}
