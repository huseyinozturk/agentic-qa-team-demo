// Builds an isolated v2 workspace outside the repository.
// Security and fair-benchmark guarantees:
// - Workspace MUST live outside the repository root.
// - All scenario metadata, checkpoints, jobs, and decisions live in a sibling
//   `<workspace>.control/` directory outside the agent-visible workspace.
// - Agents NEVER see `.arena`, `.workspace.json`, `defect-catalog.md`,
//   `expected.yaml`, `bugs/registry.yaml`, or `answer-key/`.
// - Environment knowledge is injected deterministically as `inputs/env-capabilities.json`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ROOT, loadYaml } from '../../control/lib.ts';
import { loadScenario, applyScenario } from '../../control/scenario.ts';
import { loadTracker, mergeOverlay, viewAt } from '../../control/tracker.ts';
import { loadChatChannels, mergeChatOverlay, flattenChannel } from '../../control/chat.ts';
import { sourcesEffective } from '../../control/sources.ts';
import { redact } from '../../scripts/redact.ts';
import { writeFacts } from '../../scripts/app-facts.ts';
import { PROTECTED_WEB_HARNESS_FILES } from '../adapters/sandbox.ts';
import {
  extractInventoryStatements,
  validateIntakeMode,
  type IntakeMode,
  type IntakeTicket,
} from '../requirements-intake.ts';
import type { OwnerAnswerOrigin } from '../owner-answers.ts';
import { loadTargetProfile, writeEffectiveProfile, type SourceFreshness, type TargetProfile } from '../profile.ts';

export type StatementEntry = {
  id: string;
  file: string;
  text: string;
  kind?: 'tagged' | 'free-text';
  section?: string;
  line?: number;
  sha256?: string;
  /** Freshness of the source document; absent means `current`. */
  status?: SourceFreshness;
  /** Set only on an owner answer (`OWNER-ANS A<n>`): where the question came from. */
  origin?: OwnerAnswerOrigin;
};

export type WorkspaceMeta = {
  version: 2;
  /** `project` for a target-profile workspace created by initProjectWorkspace; absent for bench workspaces. */
  mode?: 'project' | 'bench';
  scenario: string;
  clock: string;
  date: string;
  workspaceDir: string;
  controlDir: string;
  trackerHashes: Record<string, string>;
  protectedFileHashes: Record<string, string>;
  inputsFingerprint: string;
  createdAt: string;
};

export const controlDirFor = (workspaceDir: string): string => `${path.resolve(workspaceDir)}.control`;

const sha = (buf: Buffer | string): string => crypto.createHash('sha256').update(buf).digest('hex');

const walk = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? walk(p) : [p];
      })
    : [];

export function assertOutsideRepo(dir: string): void {
  const abs = path.resolve(dir);
  const rel = path.relative(ROOT, abs);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(`v2 workspace must be outside the repository (got ${abs})`);
  }
}

function copyFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, fs.statSync(src).mode);
}

// Extracts every citable statement ID from effective docs, designs, and tickets
// so deterministic gates can validate citations and coverage without an LLM.
// The bench callers omit `opts`, which keeps the exact tagged-only extraction
// they have always received; free-text and hybrid intake select another mode.
export function extractStatementInventory(
  inputsDir: string,
  tickets: IntakeTicket[],
  opts?: { mode?: IntakeMode; prefixes?: Record<string, string> },
): StatementEntry[] {
  const mode: IntakeMode = opts?.mode === undefined ? 'tagged-only' : validateIntakeMode(opts.mode);
  return extractInventoryStatements(inputsDir, tickets, mode, opts?.prefixes);
}

// Mandatory environment contract injected deterministically into every workspace
// so roles never rely on remembering to call an optional environment skill.
function buildEnvCapabilities() {
  return {
    version: 2,
    note: 'Mandatory test environment capabilities contract. Never call /admin/ directly in specs and never reset active scenario modes back to none.',
    services: {
      chain: 'web -> api -> payment | sellers | shipping',
      lifecycle: 'Pre-started by the owner/orchestrator. Roles never start, stop, or restart services.',
    },
    helpers_in_support_ts: [
      { name: 'signIn(page, email)', does: 'Signs in on /#/signin using the newest mailbox code and waits for signed-in-email-text.' },
      { name: 'readCodes(email)', does: 'Returns mailbox codes for email, newest first (each unique, never 000000).' },
      { name: 'newCode(email, send)', does: 'Runs send action and returns the newly generated code.' },
      { name: 'uniqueEmail(prefix)', does: 'Generates a fresh example.test email for test isolation.' },
      { name: 'addToCartViaUi(page, productId, qty)', does: 'Opens /#/product/<id>, sets quantity, clicks add-to-cart, expects /#/cart.' },
      { name: 'apiSignIn(email)', does: 'Signs in via API and returns auth token.' },
      { name: 'apiCall(method, route, { token, body })', does: 'Calls backend API directly and returns { status, body }.' },
      { name: 'withPaymentMode(mode, fn)', does: 'Sets payment mode for fn and restores prior mode in finally. Passing "none" is lint-forbidden.' },
      { name: 'withShippingMode(mode, fn)', does: 'Sets shipping mode for fn and restores prior mode in finally. Passing "none" is lint-forbidden.' },
      { name: 'withSellersMode(mode, fn)', does: 'Sets sellers mode for fn and restores prior mode in finally. Call syncCatalog() inside fn.' },
      { name: 'syncCatalog()', does: 'Triggers seller feed sync and returns { status, body }.' },
      { name: 'setProductPrice(id, cents)', does: 'Changes a catalog price until next spec reset.' },
      { name: 'withPaymentUnreachable(fn)', does: 'Points backend at closed payment port for fn, then restores.' },
      { name: 'withShippingUnreachable(fn)', does: 'Points backend at closed shipping port for fn, then restores.' },
      { name: 'withSellersUnreachable(fn)', does: 'Points backend at closed sellers port for fn, then restores.' },
      { name: 'advanceShipments()', does: 'Advances every shipment by one scan without changing mode.' },
    ],
    modes: {
      payment: ['none', 'decline', 'timeout', 'late-approval', 'duplicate-webhook', 'delayed-webhook', 'three-ds-required', 'refund-fails', 'injected-memo'],
      shipping: ['none', 'delayed-scans', 'lost-package', 'tracking-regression', 'address-rejected', 'create-timeout', 'outage'],
      sellers: ['none', 'stale-feed', 'malformed-record', 'wrong-currency', 'duplicate-sku', 'injected-description', 'outage'],
    },
    not_supported_in_specs: [
      'Direct /admin/ requests from spec files (lint-forbidden)',
      'Custom injected seller feed records beyond the built-in sellers modes',
      'Holding a webhook back for an arbitrary custom delay',
      'Real multi-minute waits (e.g., 10-minute OTP expiry) without clock control',
      'Inspecting outbound HTTP request logs received by third-party mock services',
      'Choosing an arbitrary next carrier status beyond advanceShipments()',
    ],
    reset_semantics: {
      before_each_spec: 'Runner resets backend data, clears payment/shipping state, keeps active scenario modes, and runs catalog sync.',
      shop_products_count: 32,
      imported_products_count_when_synced: 6,
      example_products: [
        { id: 'p-1001', name: 'Trail Backpack', seller: 'TokenMart' },
        { id: 'p-1003', name: 'Desk Lamp', seller: 'TokenMart', price: 'USD 10.00', initial_stock: 50 },
        { id: 'p-2001', name: 'Pocket Compass', seller: 'Acme Outdoor', price: 'USD 12.50', imported: true },
      ],
    },
  };
}

function flowsMd(): string {
  const dir = path.join(ROOT, 'e2e', 'web');
  const lines = ['# Automated flows (web)', '', 'case id | tickets | name', '--- | --- | ---'];
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter((n) => /^[a-z][a-z0-9-]*-\d{3}-.*\.spec\.ts$/.test(n)).sort()) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      const caseId = /^\/\/ case:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '';
      const tickets = /^\/\/ tickets:\s*(.+)$/m.exec(text)?.[1]?.replace(/[[\]]/g, '').trim() ?? '';
      const name = /^\/\/ name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '';
      if (caseId) lines.push(`${caseId} | ${tickets} | ${name}`);
    }
  }
  return lines.join('\n') + '\n';
}

export function initWorkspace(
  scenarioName: string,
  workspaceDir: string,
  opts: { profilePath?: string } = {},
): WorkspaceMeta {
  const ws = path.resolve(workspaceDir);
  assertOutsideRepo(ws);
  const ctrl = controlDirFor(ws);
  assertOutsideRepo(ctrl);

  let benchProfile: TargetProfile | null = null;
  if (opts.profilePath !== undefined) {
    const loaded = loadTargetProfile(opts.profilePath);
    if (loaded.target.environment !== 'bench') {
      throw new Error(
        `init --scenario --profile requires a bench target profile (got environment "${loaded.target.environment}")`,
      );
    }
    benchProfile = loaded;
  }

  // Validate scenario without changing global .mock-state
  const clockIso = applyScenario(scenarioName);
  const { file: scFile, sc } = loadScenario(scenarioName);
  const clockMs = Date.parse(clockIso);
  const date = clockIso.slice(0, 10);

  // Safety guard: refuse to wipe a non-empty folder unless its sibling control dir marks it as ours
  if (fs.existsSync(ws)) {
    if (!fs.statSync(ws).isDirectory()) throw new Error(`not a directory: ${ws}`);
    const existing = fs.readdirSync(ws);
    if (existing.length > 0 && !fs.existsSync(path.join(ctrl, 'meta.json'))) {
      throw new Error(`refusing to overwrite non-v2 directory: ${ws}`);
    }
    fs.rmSync(ws, { recursive: true, force: true });
  }
  if (fs.existsSync(ctrl)) fs.rmSync(ctrl, { recursive: true, force: true });

  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });

  for (const rel of ['inputs', 'work/cases', 'work/automation', 'work/evidence', 'e2e/web', 'results']) {
    fs.mkdirSync(path.join(ws, rel), { recursive: true });
  }

  // 1. Effective sources (Planted: lines, scenario name, and file origins stripped)
  const inputsDir = path.join(ws, 'inputs');
  const eff = sourcesEffective(scenarioName, inputsDir, undefined, undefined);
  if (eff.problems.length) throw new Error(`sources effective failed: ${eff.problems.join('; ')}`);
  {
    const manifestFile = path.join(inputsDir, 'sources.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as {
      files: { path: string; sha256: string; planted?: string[] }[];
    };
    for (const f of manifest.files) {
      if (!f.planted) continue;
      const p = path.join(inputsDir, f.path);
      const clean = fs.readFileSync(p, 'utf8').replace(/^Planted:.*\n/m, '');
      fs.writeFileSync(p, clean);
      f.sha256 = sha(clean);
      delete f.planted;
    }
    const stripped = manifest.files.map((f) => ({ path: f.path, sha256: f.sha256 }));
    fs.writeFileSync(manifestFile, JSON.stringify({ files: stripped }, null, 2) + '\n');
  }

  // 2. Source hierarchy
  copyFile(path.join(ROOT, 'docs', 'source-hierarchy.md'), path.join(inputsDir, 'source-hierarchy.md'));

  // 3. Redacted tracker at clock
  let tracker = loadTracker();
  if (sc.tracker) tracker = mergeOverlay(tracker, loadYaml(path.join(path.dirname(scFile), sc.tracker)));
  const view = viewAt(tracker, clockMs);
  const tickets = view.tickets.map((t) => ({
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
  const activeSprints = (tracker.sprints ?? []).filter((s) => s.active).map((s) => s.id);
  const trackerRedacted = redact(JSON.stringify({ clock: clockIso, active_sprints: activeSprints, tickets }, null, 2));
  const trackerOut = path.join(inputsDir, 'tracker', 'all-tickets.json');
  fs.mkdirSync(path.dirname(trackerOut), { recursive: true });
  fs.writeFileSync(trackerOut, trackerRedacted.text + '\n');

  // 4. Redacted chat channels
  let channels = loadChatChannels();
  if (sc.chat) channels = mergeChatOverlay(channels, loadYaml(path.join(path.dirname(scFile), sc.chat)));
  for (const c of channels) {
    const flat = flattenChannel(c);
    const red = redact(JSON.stringify({ channel: flat.channel, messages: flat.messages }, null, 2));
    const chatOut = path.join(inputsDir, 'chat', `${flat.channel}.json`);
    fs.mkdirSync(path.dirname(chatOut), { recursive: true });
    fs.writeFileSync(chatOut, red.text + '\n');
  }

  // 5. Watch data at clock (deterministic fetch in temp state)
  const stateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-fetch-'));
  try {
    fs.writeFileSync(path.join(stateTmp, 'state.json'), JSON.stringify({ scenario: scenarioName, clock: clockIso }, null, 2) + '\n');
    const watchOut = path.join(inputsDir, 'watch', `${date}-data.json`);
    fs.mkdirSync(path.dirname(watchOut), { recursive: true });
    const r = spawnSync('node', ['scripts/fetch.ts', '--source', 'yaml', '--out', watchOut], {
      cwd: ROOT,
      env: { ...process.env, MOCK_STATE_DIR: stateTmp },
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (r.status !== 0) throw new Error(`fetch watch data failed: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  } finally {
    fs.rmSync(stateTmp, { recursive: true, force: true });
  }

  // 6. Statement inventory + environment + env-capabilities + flows (NO defect-catalog!)
  const inventory = extractStatementInventory(inputsDir, tickets);
  fs.writeFileSync(path.join(inputsDir, 'statement-inventory.json'), JSON.stringify({ statements: inventory }, null, 2) + '\n');

  const services = ['payment', 'sellers', 'shipping'].map((name) => ({
    name,
    health: 'up',
    mode: (sc.integrations?.[name] as { mode?: string } | undefined)?.mode ?? 'none',
  }));
  fs.writeFileSync(
    path.join(inputsDir, 'environment.json'),
    JSON.stringify({ services, note: 'Live service health and modes at the simulation clock.' }, null, 2) + '\n',
  );
  fs.writeFileSync(path.join(inputsDir, 'env-capabilities.json'), JSON.stringify(buildEnvCapabilities(), null, 2) + '\n');
  fs.writeFileSync(path.join(inputsDir, 'flows.md'), flowsMd());

  // 7. App facts, runner source, and web e2e support rules (no app source, no answer key)
  writeFacts(path.join(ws, 'app-facts'));
  const runnerSrc = path.join(ROOT, 'runner', 'src');
  for (const f of walk(runnerSrc)) {
    const rel = path.relative(runnerSrc, f);
    copyFile(f, path.join(ws, 'runner', 'src', rel));
  }
  for (const rel of [
    'e2e/e2e.config.json',
    'e2e/smoke-allowlist.json',
    'e2e/web/playwright.config.ts',
    'e2e/web/support.ts',
    'e2e/web/README.md',
  ]) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) copyFile(src, path.join(ws, rel));
  }

  // 8. Compute tamper hashes & inputs fingerprint stored ONLY in sibling controlDir
  const trackerHashes: Record<string, string> = {};
  for (const f of walk(path.join(inputsDir, 'tracker'))) {
    trackerHashes[path.relative(ws, f)] = sha(fs.readFileSync(f));
  }
  const fpLines = walk(inputsDir)
    .sort()
    .map((f) => `${sha(fs.readFileSync(f))}  ${path.relative(inputsDir, f)}`);
  const inputsFingerprint = sha(fpLines.join('\n'));
  const protectedFileHashes: Record<string, string> = {};
  // Owner-supplied harness and lint config the agents read but must not
  // change; runVerifyGate reports any edit or deletion.
  for (const rel of [...PROTECTED_WEB_HARNESS_FILES, 'e2e/e2e.config.json', 'e2e/smoke-allowlist.json']) {
    const abs = path.join(ws, rel);
    if (fs.existsSync(abs)) protectedFileHashes[rel] = sha(fs.readFileSync(abs));
  }

  const meta: WorkspaceMeta = {
    version: 2,
    scenario: scenarioName,
    clock: clockIso,
    date,
    workspaceDir: ws,
    controlDir: ctrl,
    trackerHashes,
    protectedFileHashes,
    inputsFingerprint,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ctrl, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  if (benchProfile) writeEffectiveProfile(ctrl, benchProfile);
  return meta;
}

export function loadWorkspaceMeta(workspaceDir: string): WorkspaceMeta {
  const ctrl = controlDirFor(workspaceDir);
  const file = path.join(ctrl, 'meta.json');
  if (!fs.existsSync(file)) throw new Error(`not a v2 workspace (missing ${file})`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as WorkspaceMeta;
}
