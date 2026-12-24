// `perf-export` (real, Phase 4c of docs/adr/startup-onboarding-roadmap.md): a
// checked load script as a folder that runs without this repository. Load, stress
// and soak tests are the customer's decision, on the customer's infrastructure;
// `perf-run` stays small. `$0`, and nothing is sent.
//
// The folder holds the script byte for byte, a manifest with its hashes, the names
// of its variables and instructions. A value of a variable is in none of them:
// this module never reads the environment.
//
// The folder is written beside its place and moved there in one step, so a half
// written one never looks complete. It is refused inside the repository, the
// workspace and its control folder, behind a link, and over anything that exists.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../../control/lib.ts';
import { guarded, openPerfControl } from './approvals.ts';
import { callsPerIteration, readVerifiedScript, type VerifiedScript } from './read-script.ts';
import { API_ORIGIN_ENV, PerfLoadError, WEB_ORIGIN_ENV, type PerfExportManifest } from './types.ts';

function fail(message: string): never {
  throw new PerfLoadError(message);
}

export type PerfExportOptions = { workspaceDir: string; journey: string; out: string };
export type PerfExportResult = {
  version: 1;
  /** The new folder, and the files in it. */
  directory: string;
  files: string[];
  manifest: PerfExportManifest;
};

// ---------------------------------------------------------------- the place

const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/**
 * The real path of the folder to create. Every folder above it must be a real one.
 * Only a link directly below the root is followed, as macOS has for `/tmp` and
 * `/var`: nobody but the administrator can make one there.
 */
function resolveOutDir(out: string, workspaceDir: string, controlDir: string): string {
  if (typeof out !== 'string' || out.trim() === '' || out.includes('\0')) fail('--out must be the path of a new folder');
  const abs = path.resolve(out);
  const { root } = path.parse(abs);
  let current = root;
  for (const segment of path.relative(root, abs).split(path.sep)) {
    const parent = current;
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined && current !== abs) fail(`the folder above --out does not exist: ${path.dirname(abs)}`);
    if (stat?.isSymbolicLink() && (parent !== root || current === abs)) fail('--out must not be a symlink or lie behind one (refused)');
    if (stat && !stat.isSymbolicLink() && !stat.isDirectory()) fail('--out must be a new folder, not a file (refused)');
  }
  // `native` also gives the letter case of the disk: macOS opens `/WS` and `/ws` as one folder.
  const target = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs));
  const places = [target, ...(fs.existsSync(target) ? [fs.realpathSync.native(target)] : [])];
  for (const [name, dir] of [['repository', ROOT], ['workspace', workspaceDir], ['control folder', controlDir]] as const) {
    if (places.some((place) => isInside(fs.realpathSync.native(dir), place))) fail(`--out must be outside the ${name}`);
  }
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) fail('--out already exists and is not empty (refused)');
  return target;
}

// ---------------------------------------------------------------- the content

function manifestOf({ meta }: VerifiedScript): PerfExportManifest {
  return {
    version: 1,
    kind: 'perf-export-manifest',
    observed_only: true,
    journey: meta.journey,
    mode: meta.mode,
    script_file: `${meta.journey}.k6.js`,
    script_sha256: meta.script_sha256,
    trace_sha256: meta.trace_sha256,
    batch_per_host: meta.batch_per_host,
    target_hosts: meta.target_hosts,
    target_origins: meta.target_origins,
    required_env_vars: meta.required_env_vars,
    fidelity: meta.fidelity,
  };
}

const describeEnv = (name: string): string => {
  if (name === WEB_ORIGIN_ENV) return 'scheme, host and port of the web application, without a path';
  if (name === API_ORIGIN_ENV) return 'scheme, host and port of the API, without a path';
  return name.startsWith('QA_ACTOR_') ? 'credential of the test account' : 'a value that the rules of the script name';
};

const envExample = (names: readonly string[]): string => [
  '# Variables of the load script. Copy this file to a place outside version control',
  "# and fill in the values there, each in single quotes ('\\'' stands for a quote in a",
  '# value). Never commit credentials.',
  ...names.map((name) => `${name}=`),
  '',
].join('\n');

function readme(manifest: PerfExportManifest, { calls, signs_in: signsIn, writes }: ReturnType<typeof callsPerIteration>): string {
  const { script_file: script, batch_per_host: batch, required_env_vars: names, fidelity } = manifest;
  const changing = Object.entries(writes).map(([method, times]) => `${times} ${method}`).join(', ');
  return `# Load script: ${manifest.journey}

The calls of one recorded user journey as a k6 script. It was compiled from a
recording, without a model, and replayed once with 1 virtual user: count, method,
path, status class and order matched the recording (k6 ${fidelity.k6_version},
${fidelity.verified_at}, on ${fidelity.verified_target_hosts.join(', ')}).

That check says that the script **is** the journey. It says nothing about speed or
capacity, and a load run proves no functional requirement.

| File | Content |
| --- | --- |
| \`${script}\` | The script. Do not edit it: a changed script is not the one that was checked. |
| \`manifest.json\` | Hashes, hosts of the check and the names of the variables |
| \`env.example\` | The variables without values |

## Before you start

1. **Get the approval of whoever owns the target.** Never run load against
   production, or against a system that others use, without it. A load test looks
   like an attack to a provider, a firewall and an on-call team.
2. Use a test environment and a test account. One journey sends ${calls} call(s)${changing === '' ? '' : `, of
   which ${changing} can change data every time`}.${signsIn ? '\n   Each journey signs in again, which a sign-in limit can stop.' : ''}
3. Compare the hash of the script with \`script_sha256\` in \`manifest.json\`:
   \`shasum -a 256 ${script}\`

## Variables

${names.map((name) => `- \`${name}\`: ${describeEnv(name)}`).join('\n')}

## Run it

First copy \`env.example\` to a place outside version control, for example
\`../load.env\`, and fill in the values there. The numbers below are an example, not a
recommendation:

\`\`\`sh
. ../load.env

env -i PATH="$PATH" HOME="$(mktemp -d)" \\
  k6 run --vus 50 --duration 10m --rps 200 \\
  --batch ${batch} --batch-per-host ${batch} \\
  --include-system-env-vars=false --no-usage-report --quiet --log-format raw \\
${names.map((name) => `  -e ${name}="$${name}" \\`).join('\n')}
  ${script}
\`\`\`

- \`env -i\` and the new \`HOME\` matter: \`K6_*\` variables and a k6 settings file
  change what k6 does. A flag wins over them for a limit, so pass every limit as a
  flag. The flags here do not stop \`K6_OUT\`, \`K6_LOG_OUTPUT\` or \`K6_HTTP_DEBUG\`.
- \`--include-system-env-vars=false\` keeps the other variables of the computer out
  of the script.
- \`-e\` shows the credentials to other processes of the same computer while k6 runs.
  Use a machine of your own and a test account whose password you can change.
- \`--duration\` ends the start of new journeys; running ones get up to 30 more
  seconds. For ramps use \`--stage\` in place of \`--vus\` and \`--duration\`.

## Keep secrets out of the results

- **Do not use \`--out json\` or \`--out csv\`.** They write lines for every call, and k6
  puts the full address there when a call has no name of its own: query values and
  tokens included. This script names its calls, but an edited script or another
  version of k6 may not. The same holds for every other \`--out\`.
- Keep \`--log-format raw\`. In its usual format k6 prints the full address of each
  request that failed.
- Do not use \`--http-debug\`: it prints every request with its address and headers.
- With \`--quiet\` the script prints one line of JSON at the end: numbers without an
  address. Add \`> ../result.json\` to keep it.

## Read the result

- **Exit code 0 only means that k6 ran and no threshold was crossed.** Look at
  \`iterations\` and \`http_reqs\` first: a run that sent nothing has nothing to say.
- Exit code 99 means that an answer had another status class than the recording, or
  that a journey ended early. The latency then belongs to another journey.
- \`http_req_failed\` counts every answer of HTTP 400 or higher, also one that the
  recording had.
- There is no thinking time between the calls, and every virtual user asks for the
  records of the recording. Real users are slower and more varied, and a cache can
  help this script more than it helps them.
`;
}

// ---------------------------------------------------------------- the command

/** Write the bundle of one checked script to a new folder. */
export function perfExport(opts: PerfExportOptions): PerfExportResult {
  const { workspaceDir, controlDir } = openPerfControl(opts.workspaceDir);
  const verified = readVerifiedScript(controlDir, opts.journey);
  const target = guarded(() => resolveOutDir(opts.out, workspaceDir, controlDir));
  const manifest = manifestOf(verified);
  const files: Array<[string, string | Buffer]> = [
    [manifest.script_file, verified.script],
    ['manifest.json', `${JSON.stringify(manifest, null, 2)}\n`],
    ['env.example', envExample(manifest.required_env_vars)],
    ['README.md', readme(manifest, callsPerIteration(verified.meta))],
  ];
  const draft = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  guarded(() => {
    try {
      fs.mkdirSync(draft, { mode: 0o755 });
      for (const [name, content] of files) fs.writeFileSync(path.join(draft, name), content, { flag: 'wx', mode: 0o644 });
      // Replaces an empty folder and nothing else: a file, a link or a folder with content makes it fail.
      fs.renameSync(draft, target);
    } catch (error) {
      fs.rmSync(draft, { recursive: true, force: true });
      throw error;
    }
  });
  return { version: 1, directory: target, files: files.map(([name]) => name), manifest };
}
