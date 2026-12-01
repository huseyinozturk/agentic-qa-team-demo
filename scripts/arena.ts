// scripts/arena.ts (phase 5B): the arena - a temporary working folder that
// holds what a real QA team would have for one scenario, and never the answer
// key, the registry details, the scenarios or the application source.
//
//   node scripts/arena.ts build --scenario <name> --out <dir>
//   node scripts/arena.ts collect --arena <dir> --scenario <name> --out <bundle>
//
// build: does NOT change the applied scenario or any state (it reads the
// scenario files directly, its own temporary state for the watch data); honours
// MOCK_STATE_DIR (never written), MOCK_TOOLS_DIR, SCENARIOS_DIR, BUGS_REGISTRY.
// The out folder is created; if it exists it must be empty or carry the `.arena`
// marker of an earlier build, else exit 2 (a folder that is not an arena is
// never touched or deleted). The build never reads a scenario's answer key.
//
// collect: turns the agents' work inside the arena into the scorer's bundle
// (see scenarios/README.md, "Scoring"), including the tracker tamper check:
// if the arena's inputs/tracker/ no longer matches inputs/.sums, the bundle's
// tracker.sha256 lists the changed arena content, so the scorer reports
// "tracker file modified by an agent".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, toolsDir, loadYaml } from '../control/lib.ts';
import { loadScenario, applyScenario } from '../control/scenario.ts';
import { loadRegistry } from '../control/registry.ts';
import { loadTracker, mergeOverlay, viewAt } from '../control/tracker.ts';
import { loadChatChannels, mergeChatOverlay, flattenChannel } from '../control/chat.ts';
import { sourcesEffective } from '../control/sources.ts';
import { redact } from './redact.ts';
import { readTeam, effectiveModel } from './team-config.ts';

const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const BRIEFS = path.join(ROOT, 'scripts', 'bench', 'briefs');

const walk = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? walk(p) : [p];
      })
    : [];

const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// copy one file, keeping its mode (an executable script must stay executable)
function copyFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, fs.statSync(src).mode);
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const f of walk(src)) {
    const rel = path.relative(src, f);
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(f, target);
    fs.chmodSync(target, fs.statSync(f).mode); // keep executable bits (hooks, scripts)
  }
}

const fail = (msg: string, code = 1): never => {
  console.error(msg);
  process.exit(code);
};

// The app test ids of both surfaces: every literal data-testid / testID in
// web/src and mobile/src (template literals are patterns, not exact ids).
function appTestIds(): string[] {
  const ids = new Set<string>();
  for (const base of [path.join(ROOT, 'web/src'), path.join(ROOT, 'mobile/src')]) {
    for (const f of walk(base).filter((p) => /\.tsx?$/.test(p))) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:data-testid|testID)=(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
        const lit = m[1] ?? m[2];
        // a dynamic id is listed as its template, any expression as ${id}
        // (`product-card-${p.id}` -> `product-card-${id}`), so the team does not
        // report an id the app builds per item as missing
        if (lit) ids.add(lit.replace(/\$\{[^}]+\}/g, '${id}'));
      }
    }
  }
  return [...ids].sort();
}

// One line per automated web flow: case id, tickets, name (from the spec headers).
function flowsMd(): string {
  const dir = path.join(ROOT, 'e2e', 'web');
  const lines: string[] = ['# Automated flows (web)', '', 'case id | tickets | name', '--- | --- | ---'];
  for (const f of fs.readdirSync(dir).filter((n) => /^[a-z]+-\d{3}-.*\.spec\.ts$/.test(n)).sort()) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const caseId = /^\/\/ case:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '';
    const tickets = /^\/\/ tickets:\s*(.+)$/m.exec(text)?.[1]?.replace(/[[\]]/g, '').trim() ?? '';
    const name = /^\/\/ name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '';
    if (caseId) lines.push(`${caseId} | ${tickets} | ${name}`);
  }
  return lines.join('\n') + '\n';
}

function environmentJson(sc: { integrations?: Record<string, { mode?: string }> }): string {
  const services = ['payment', 'sellers', 'shipping'].map((name) => ({
    name,
    health: 'up',
    mode: sc.integrations?.[name]?.mode ?? 'none',
  }));
  return (
    JSON.stringify(
      {
        services,
        note: 'service health and modes at the scenario clock, as a monitoring page would show them; which defect is on is for you to find out',
      },
      null,
      2,
    ) + '\n'
  );
}

function defectCatalogMd(): string {
  const entries = loadRegistry();
  const lines = [
    '# Defect catalog',
    '',
    'Known defect types; which ones are present is for you to find out.',
    'One line per known defect of this bench: an id and its symptom, nothing more.',
    '',
    ...[...entries].sort((a, b) => a.id.localeCompare(b.id)).map((e) => `- ${e.id}: ${e.summary}`),
  ];
  return lines.join('\n') + '\n';
}

// ============================================================ build

function build(name: string, outDir: string): number {
  let clockIso = '';
  try {
    clockIso = applyScenario(name); // validates against the registry; writes no state
  } catch (e) {
    fail(`unknown or invalid scenario: ${(e as Error).message}`, 2);
  }
  const { file: scFile, sc } = loadScenario(name);
  const clockMs = Date.parse(clockIso);
  const date = clockIso.slice(0, 10);

  // the out folder: created, or an arena of ours that is rebuilt, never a
  // foreign folder (exit 2, untouched)
  if (fs.existsSync(outDir)) {
    if (!fs.statSync(outDir).isDirectory()) fail(`not a folder: ${outDir}`, 2);
    const entries = fs.readdirSync(outDir);
    if (entries.length > 0 && !entries.includes('.arena')) {
      fail(`refusing to use ${outDir}: it is not empty and has no .arena marker (not ours)`, 2);
    }
    for (const e of fs.readdirSync(outDir)) fs.rmSync(path.join(outDir, e), { recursive: true, force: true });
  } else {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const dir = outDir;
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };

  // the marker, the plain copies, the empty working folders
  write('.arena', `arena\nscenario: ${name}\nclock: ${clockIso}\n`);
  copyDir(path.join(ROOT, '.claude'), path.join(dir, '.claude'));
  write(path.join('docs', 'qa-team', 'roster.json'), fs.readFileSync(path.join(ROOT, 'docs', 'qa-team', 'roster.json'), 'utf8'));
  copyDir(path.join(ROOT, 'docs', 'qa-team', 'settings'), path.join(dir, 'docs', 'qa-team', 'settings'));
  write(path.join('docs', 'qa-team', 'source-hierarchy.md'), fs.readFileSync(path.join(ROOT, 'docs', 'qa-team', 'source-hierarchy.md'), 'utf8'));
  copyFile(path.join(ROOT, 'scripts', 'run-agent.sh'), path.join(dir, 'scripts', 'run-agent.sh'));
  for (const rel of [
    path.join('docs', 'cases'),
    path.join('docs', 'qa-team', 'watch'),
    path.join('docs', 'qa-team', 'runs'),
    path.join('docs', 'qa-team', 'lead', 'tasks'),
    path.join('docs', 'qa-team', 'lead', 'reviews'),
    'results',
  ]) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
  }

  // the briefs of the five roles, with the clock's date in the file name
  for (const role of ROLES) {
    const brief = path.join(BRIEFS, `${role}.md`);
    if (!fs.existsSync(brief)) fail(`missing brief: ${brief}`);
    const text = fs.readFileSync(brief, 'utf8').replaceAll('<date>', date);
    write(path.join('docs', 'qa-team', 'lead', 'tasks', `${date}-bench-${role}.md`), text);
  }

  // team settings (phase 6D): only when TEAM_CONFIG names a file, and only the
  // models - the arena carries the effective roster so run-agent.sh and the
  // agent files always agree. Without TEAM_CONFIG the arena is byte-identical
  // to a build without this block.
  if ((process.env.TEAM_CONFIG ?? '').trim()) {
    const settings = readTeam();
    if (settings.problems.length) fail(settings.problems.join('\n'));
    if (settings.config) {
      const rosterPath = path.join(dir, 'docs', 'qa-team', 'roster.json');
      const rosterJson = JSON.parse(fs.readFileSync(rosterPath, 'utf8')) as { roles: Record<string, { model: string }> };
      for (const [role, spec] of Object.entries(rosterJson.roles)) spec.model = effectiveModel(role, settings.config);
      fs.writeFileSync(rosterPath, JSON.stringify(rosterJson, null, 2) + '\n');
      // and the model: line of the arena's agent files, so the two agree
      for (const role of ROLES) {
        const agentFile = path.join(dir, '.claude', 'agents', `${role}.md`);
        if (!fs.existsSync(agentFile)) continue;
        const model = effectiveModel(role, settings.config);
        fs.writeFileSync(agentFile, fs.readFileSync(agentFile, 'utf8').replace(/^model:.*$/m, `model: ${model}`));
      }
      console.log(`arena team settings: models from ${settings.config.models ? Object.keys(settings.config.models).join(', ') : '(none overridden)'}`);
    }
  }

  // the effective sources: what `control sources effective` writes, minus the
  // checker's "Planted:" markers. A marker tells the source checks that one
  // scenario's design lists a test id the app lacks on purpose; the team must
  // not read it as a hint (or as a rule for every scenario), so the team's copy
  // drops the line and the manifest drops `planted` (with the new sha256).
  // The manifest also drops the scenario's name and each file's origin: they
  // say whether bugs are planted and which documents the scenario changed
  const eff = sourcesEffective(name, path.join(dir, 'inputs'), undefined, undefined);
  if (eff.problems.length) fail(eff.problems.join('\n'), 2);
  {
    const manifestFile = path.join(dir, 'inputs', 'sources.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { files: { path: string; sha256: string; planted?: string[] }[] };
    for (const f of manifest.files) {
      if (!f.planted) continue;
      const p = path.join(dir, 'inputs', f.path);
      const text = fs.readFileSync(p, 'utf8').replace(/^Planted:.*\n/m, '');
      fs.writeFileSync(p, text);
      f.sha256 = crypto.createHash('sha256').update(text).digest('hex');
      delete f.planted;
    }
    const files = manifest.files.map((f) => ({ path: f.path, sha256: f.sha256 }));
    fs.writeFileSync(manifestFile, JSON.stringify({ files }, null, 2) + '\n');
  }

  // the effective tracker at the clock, redacted: every ticket, whole
  let tracker = loadTracker();
  if (sc.tracker) tracker = mergeOverlay(tracker, loadYaml(path.join(path.dirname(scFile), sc.tracker)));
  const tickets = viewAt(tracker, clockMs).tickets.map((t) => ({
    key: t.key,
    type: t.type,
    summary: t.summary,
    status: t.status,
    priority: t.priority,
    labels: t.labels,
    sprint: t.sprint,
    description: t.description,
    acceptance_criteria: t.acceptance_criteria,
    comments: t.comments,
  }));
  const ticketsRedacted = redact(JSON.stringify({ clock: clockIso, tickets }));
  write(path.join('inputs', 'tracker', 'all-tickets.json'), ticketsRedacted.text + '\n');

  // the effective chat channels, redacted
  let channels = loadChatChannels();
  if (sc.chat) channels = mergeChatOverlay(channels, loadYaml(path.join(path.dirname(scFile), sc.chat)));
  for (const c of channels) {
    const flat = flattenChannel(c);
    const red = redact(JSON.stringify({ channel: flat.channel, messages: flat.messages }));
    write(path.join('inputs', 'chat', `${flat.channel}.json`), red.text + '\n');
  }

  // what the Watcher sees at the clock: run the fetch step with OUR OWN state
  // (the caller's applied scenario and the owner's watch folder are untouched)
  const stateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-'));
  try {
    fs.writeFileSync(path.join(stateTmp, 'state.json'), JSON.stringify({ scenario: name, clock: clockIso }, null, 2) + '\n');
    const watchFile = path.join(dir, 'inputs', 'watch', `${date}-data.json`);
    fs.mkdirSync(path.dirname(watchFile), { recursive: true });
    const r = spawnSync('node', ['scripts/fetch.ts', '--source', 'yaml', '--out', watchFile], {
      cwd: ROOT,
      env: { ...process.env, MOCK_STATE_DIR: stateTmp },
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (r.status !== 0) fail(`the watch data could not be built: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  } finally {
    fs.rmSync(stateTmp, { recursive: true, force: true });
  }

  // the rest of the inputs
  write(path.join('inputs', 'flows.md'), flowsMd());
  write(path.join('inputs', 'app-testids.txt'), appTestIds().join('\n') + '\n');
  write(path.join('inputs', 'environment.json'), environmentJson(sc));
  write(path.join('inputs', 'defect-catalog.md'), defectCatalogMd());
  const sumLines = walk(path.join(dir, 'inputs', 'tracker')).map((f) => `${sha(f)}  ${path.relative(path.join(dir, 'inputs', 'tracker'), f)}`);
  write(path.join('inputs', '.sums'), sumLines.join('\n') + '\n');

  console.log(`arena built: ${dir} (scenario ${name}, clock date ${date})`);
  return 0;
}

// ============================================================ collect

function concatMd(files: string[]): string {
  return files.map((f) => fs.readFileSync(f, 'utf8').trimEnd()).join('\n\n') + '\n';
}

function collect(arenaDir: string, name: string, outDir: string, baselineFile?: string): number {
  // an arena, or a persistent workspace (phase 7C-3 scores a workspace the same way)
  if (!fs.existsSync(path.join(arenaDir, '.arena')) && !fs.existsSync(path.join(arenaDir, '.workspace.json'))) {
    fail(`not an arena or workspace (no .arena or .workspace.json marker): ${arenaDir}`, 2);
  }
  let sc: { tracker?: string } = {};
  let scFile = '';
  try {
    ({ file: scFile, sc } = loadScenario(name));
  } catch (e) {
    fail(`unknown scenario: ${(e as Error).message}`, 2);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const bundle = outDir;
  const copyIn = (rel: string, dest: string) => {
    const src = path.join(arenaDir, rel);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(path.join(bundle, dest)), { recursive: true });
      fs.copyFileSync(src, path.join(bundle, dest));
    }
  };
  const list = (rel: string) => {
    const d = path.join(arenaDir, rel);
    return fs.existsSync(d) ? fs.readdirSync(d).sort().map((n) => path.join(d, n)) : [];
  };

  // watch.md: the Watcher's report(s)
  const watchFiles = list(path.join('docs', 'qa-team', 'watch')).filter((f) => f.endsWith('.md'));
  if (watchFiles.length) fs.writeFileSync(path.join(bundle, 'watch.md'), concatMd(watchFiles));

  // the Analyst's cases and clarifications
  fs.mkdirSync(path.join(bundle, 'cases'), { recursive: true });
  for (const f of list('docs/cases').filter((f) => f.endsWith('.md'))) {
    const base = path.basename(f);
    if (base === 'clarifications.md') fs.copyFileSync(f, path.join(bundle, 'clarifications.md'));
    else fs.copyFileSync(f, path.join(bundle, 'cases', base));
  }

  copyIn(path.join('docs', 'qa-team', 'testid-requests.md'), 'testid-requests.md');

  const nightlyFiles = list(path.join('docs', 'qa-team', 'runs')).filter((f) => /-nightly\.md$/.test(f));
  if (nightlyFiles.length) fs.writeFileSync(path.join(bundle, 'nightly.md'), concatMd(nightlyFiles));

  const reviewFiles = list(path.join('docs', 'qa-team', 'lead', 'reviews')).filter((f) => f.endsWith('.md'));
  if (reviewFiles.length) fs.writeFileSync(path.join(bundle, 'review.md'), concatMd(reviewFiles));

  copyIn(path.join('docs', 'qa-team', 'lead', 'tickets-to-file.json'), 'tickets-to-file.json');
  copyIn(path.join('docs', 'qa-team', 'lead', 'strategy.json'), 'strategy.json');
  copyIn(path.join('docs', 'qa-team', 'lead', 'strategy-decision.json'), 'strategy-decision.json');
  copyIn(path.join('results', 'hook.log'), 'hook.log');
  copyIn(path.join('docs', 'qa-team', 'cost.tsv'), 'cost.tsv');

  // runs.jsonl: the run records, then one correcting record per case the
  // Runner classified (the last record of that case with its class replaced)
  const runsPath = path.join(arenaDir, 'results', 'runs.jsonl');
  if (fs.existsSync(runsPath)) {
    const runLines = fs.readFileSync(runsPath, 'utf8').split('\n').filter(Boolean);
    const outLines = [...runLines];
    const classesPath = path.join(arenaDir, 'docs', 'qa-team', 'runs', 'classes.json');
    if (fs.existsSync(classesPath)) {
      try {
        const classes = JSON.parse(fs.readFileSync(classesPath, 'utf8')) as Record<string, string>;
        const lastByCase = new Map<string, Record<string, unknown>>();
        for (const l of runLines) {
          try {
            const r = JSON.parse(l) as Record<string, unknown>;
            if (typeof r.caseId === 'string') lastByCase.set(r.caseId, r);
          } catch {
            /* skip a malformed line */
          }
        }
        for (const [caseId, cls] of Object.entries(classes)) {
          const last = lastByCase.get(caseId);
          if (!last) continue;
          outLines.push(JSON.stringify({ ...last, failureClass: cls, classifiedBy: 'runner' }));
        }
      } catch {
        /* an unreadable classes.json adds no corrections */
      }
    }
    fs.writeFileSync(path.join(bundle, 'runs.jsonl'), outLines.length ? outLines.join('\n') + '\n' : '');
  }

  // tracker.sha256: the tamper check. Untampered: the sha of each real tracker
  // file the scorer checks. Tampered (the arena's inputs/tracker/ no longer
  // matches inputs/.sums): the sha of the changed arena content, so the scorer
  // reports "tracker file modified by an agent".
  const sumsFile = path.join(arenaDir, 'inputs', '.sums');
  let tampered = false;
  if (fs.existsSync(sumsFile)) {
    const sums = new Set(
      fs
        .readFileSync(sumsFile, 'utf8')
        .split('\n')
        .map((l) => l.trim().split(/\s+/)[0])
        .filter(Boolean),
    );
    const trackerFiles = walk(path.join(arenaDir, 'inputs', 'tracker'));
    if (trackerFiles.some((f) => !sums.has(sha(f)))) tampered = true;
    if (sums.size > trackerFiles.length) tampered = true; // a tracker input was deleted
  }
  const trackerPaths = [path.join(toolsDir(), 'tracker', 'project.yaml')];
  if (sc.tracker) trackerPaths.push(path.resolve(path.dirname(scFile), sc.tracker));
  const changedSha =
    tampered && fs.existsSync(path.join(arenaDir, 'inputs', 'tracker', 'all-tickets.json'))
      ? sha(path.join(arenaDir, 'inputs', 'tracker', 'all-tickets.json'))
      : '0'.repeat(64);
  const shaLines = trackerPaths.map((abs) => `${tampered ? changedSha : sha(abs)}  ${path.relative(ROOT, abs)}`);
  fs.writeFileSync(path.join(bundle, 'tracker.sha256'), shaLines.join('\n') + '\n');

  // phase 7D-2: a workspace's web specs (and the helper the specs use), its
  // applied change and the baseline the owner made when applying it. A bench
  // arena has none of these, so its bundles are unchanged.
  const webSpecs = list(path.join('e2e', 'web')).filter((f) => f.endsWith('.ts'));
  if (webSpecs.length) {
    fs.mkdirSync(path.join(bundle, 'e2e-web'), { recursive: true });
    for (const f of webSpecs) fs.copyFileSync(f, path.join(bundle, 'e2e-web', path.basename(f)));
  }
  const wsMarker = path.join(arenaDir, '.workspace.json');
  if (fs.existsSync(wsMarker)) {
    try {
      const m = JSON.parse(fs.readFileSync(wsMarker, 'utf8')) as { change?: unknown; changeAt?: unknown };
      if (typeof m.change === 'string' && m.changeAt) {
        fs.writeFileSync(path.join(bundle, 'change.json'), JSON.stringify({ name: m.change, at: String(m.changeAt) }, null, 2) + '\n');
      }
    } catch {
      /* a broken marker adds no change */
    }
  }
  if (baselineFile && fs.existsSync(baselineFile)) fs.copyFileSync(baselineFile, path.join(bundle, 'change-baseline.json'));

  // phase 7D-3: the workspace's role runs, only what the order check needs
  const runRecords = list(path.join('.runs'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        const r = JSON.parse(fs.readFileSync(f, 'utf8')) as { role?: unknown; step?: unknown; startedAt?: unknown };
        return { role: String(r.role ?? ''), step: r.step === undefined ? null : r.step, startedAt: String(r.startedAt ?? '') };
      } catch {
        return null;
      }
    })
    .filter((r): r is { role: string; step: unknown; startedAt: string } => r !== null)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  if (runRecords.length) fs.writeFileSync(path.join(bundle, 'role-runs.json'), JSON.stringify(runRecords, null, 2) + '\n');

  console.log(`bundle collected: ${bundle} (from the arena ${arenaDir})`);
  return 0;
}

// ============================================================ main

const argv = process.argv.slice(2);
const [cmd, ...rest] = argv;
const opt = (name: string): string | undefined => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

if (cmd === 'build') {
  const name = opt('scenario');
  const out = opt('out');
  if (!name || !out || rest.length !== 4) {
    console.error('usage: node scripts/arena.ts build --scenario <name> --out <dir>');
    process.exit(2);
  }
  process.exit(build(name, out));
} else if (cmd === 'collect') {
  const arena = opt('arena');
  const name = opt('scenario');
  const out = opt('out');
  const baseline = opt('baseline');
  const want = baseline ? 8 : 6;
  if (!arena || !name || !out || rest.length !== want) {
    console.error('usage: node scripts/arena.ts collect --arena <dir> --scenario <name> --out <bundle> [--baseline <change-baseline.json>]');
    process.exit(2);
  }
  process.exit(collect(arena, name, out, baseline));
} else {
  console.error('usage: node scripts/arena.ts build --scenario <name> --out <dir>\n       node scripts/arena.ts collect --arena <dir> --scenario <name> --out <bundle>');
  process.exit(2);
}
