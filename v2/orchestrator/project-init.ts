// Project-mode workspace initialization from a TargetProfile.
//
// A project workspace contains only the profile's declared sources and
// profile-derived facts. It never inherits TokenMart's prompt facts, runner
// services, `/admin` helpers or bench control files. The workspace and its
// sibling control directory must live outside the repository, with no symlink
// in any path segment; profile sources are read relative to the project file
// with symlink and project-root escape checks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT } from '../../control/lib.ts';
import { loadTargetProfile, writeEffectiveProfile, type SourceFreshness, type TargetProfile } from '../profile.ts';
import { locatorPolicy, type LocatorPolicy } from './locator-policy.ts';
import { intakeRequirements } from '../requirements-intake.ts';
import { assertNoWorkspaceSymlinkEscape } from '../adapters/sandbox.ts';
import { assertTargetEgress } from './target-egress.ts';
import { assertOutsideRepo, controlDirFor, type WorkspaceMeta } from './workspace.ts';
import { readOptionalRegularFileBytes, writeRegularFile } from './safe-fs.ts';
import {
  renderWorkspaceSkillGuide,
  WORKSPACE_SKILL_GUIDE_PATH,
} from '../skills/test-case-design/render.ts';

const sha = (value: Buffer | string): string => crypto.createHash('sha256').update(value).digest('hex');

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function canonicalExistingOrParent(target: string): string {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(canonicalExistingOrParent(parent), path.basename(abs));
  }
}

/** A trusted anchor (cwd or OS temp dir) below which every segment is checked for symlinks. */
function symlinkAnchor(abs: string): { root: string; segments: string[] } {
  const anchors: string[] = [];
  for (const candidate of [process.cwd(), os.tmpdir()]) {
    const lexical = path.resolve(candidate);
    anchors.push(lexical);
    try {
      anchors.push(fs.realpathSync(lexical));
    } catch {
      // Ignore an unavailable anchor; the filesystem-root walk still applies.
    }
  }
  for (const root of anchors) {
    if (root === path.parse(root).root) continue;
    const rel = path.relative(root, abs);
    if (rel === '') return { root, segments: [] };
    const segments = rel.split(path.sep);
    if (!path.isAbsolute(rel) && segments[0] !== '..') return { root, segments };
  }
  const fsRoot = path.parse(abs).root;
  const segments = path.relative(fsRoot, abs).split(path.sep).filter(Boolean);
  if (segments.length < 2) return { root: fsRoot, segments };
  return { root: path.join(fsRoot, segments[0]), segments: segments.slice(1) };
}

/**
 * Refuse any symlink in the path at or below the trusted anchor. Missing
 * trailing segments are allowed; the existing anchor itself must be a real
 * directory when it exists.
 */
function assertNoSymlinkSegments(target: string, label: string, opts: { allowMissing: boolean }): void {
  const abs = path.resolve(target);
  const { root, segments } = symlinkAnchor(abs);
  let current = root;
  let existsRoot = false;
  try {
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`${label}: path anchor is a symlink or not a directory`);
    }
    existsRoot = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  let missing = !existsRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        missing = true;
        break;
      }
      throw new Error(`${label}: cannot inspect ${current}: ${(error as Error).message}`);
    }
    if (stat.isSymbolicLink()) throw new Error(`${label}: refuses a symlink in path segment ${segment}`);
  }
  if (missing && !opts.allowMissing) throw new Error(`${label}: path does not exist`);
}

function assertOutsideRepoReal(target: string): void {
  const repoReal = fs.realpathSync(ROOT);
  const targetReal = canonicalExistingOrParent(target);
  if (isInside(repoReal, targetReal) || isInside(targetReal, repoReal)) {
    throw new Error(`v2 workspace must be outside the repository (got ${path.resolve(target)})`);
  }
}

function resolveProjectFile(projectRoot: string, relative: string, label: string): string {
  const lexicalRoot = path.resolve(projectRoot);
  const abs = path.resolve(lexicalRoot, relative);
  if (abs === lexicalRoot || !isInside(lexicalRoot, abs)) {
    throw new Error(`${label}: path "${relative}" escapes the project directory`);
  }
  assertNoSymlinkSegments(abs, label, { allowMissing: false });
  const stat = fs.lstatSync(abs);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${label}: ${relative} is not a regular file`);
  const realRoot = fs.realpathSync(lexicalRoot);
  const real = fs.realpathSync(abs);
  if (!isInside(realRoot, real) || real === realRoot) {
    throw new Error(`${label}: path "${relative}" escapes the project directory`);
  }
  return abs;
}

function enabledSurfaces(profile: TargetProfile): Array<'api' | 'web'> {
  const out: Array<'api' | 'web'> = [];
  if (profile.surfaces.api.enabled) out.push('api');
  if (profile.surfaces.web.enabled) out.push('web');
  return out;
}

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile()) out.push(abs);
    }
  };
  visit(dir);
  return out;
}

function sourceHierarchy(profile: TargetProfile): string {
  return [
    '# Source hierarchy',
    '',
    ...profile.sources.hierarchy.map((entry, index) => `${index + 1}. ${entry}`),
    '',
  ].join('\n');
}

function projectFlowsMd(): string {
  return [
    '# Automated flows (web)',
    '',
    'case id | tickets | name',
    '--- | --- | ---',
    '',
  ].join('\n');
}

/** The locator rule of the generated harness README, one sentence per `locatorPolicy` mode. */
function readmeLocatorRule(policy: LocatorPolicy): string {
  const semantic = 'prefer semantic roles, labels and visible text';
  switch (policy.testIds.mode) {
    case 'none':
      return `${semantic}; this project declares no \`data-testid\` values, so use none`;
    case 'allowlist':
      return `${semantic}; use an allowlisted \`data-testid\` value only when no semantic locator singles out the element, and no other one`;
    case 'all':
      return `${semantic}; a \`data-testid\` value is allowed only when no semantic locator singles out the element`;
    case 'app-facts':
      return 'locate elements by `data-testid`, using only the ids in `app-facts/testids.json`';
  }
}

function readmeProjectNeutral(profile: TargetProfile): string {
  const supportModule = profile.harness.support_module ?? null;
  return [
    '# Web end-to-end harness',
    '',
    '- Write one Playwright spec per case under `e2e/web/<case-id>-<slug>.spec.ts` with the four-line `// case`, `// tickets`, `// name`, `// tags` header.',
    `- Follow the locator policy in \`inputs/env-capabilities.json\`: ${readmeLocatorRule(locatorPolicy(profile))}.`,
    '- Never hardcode credentials and never read actor credential environment variables inside a spec file. Use the runner-provided helpers.',
    supportModule ? `- Shared helpers live in \`e2e/web/support.ts\` (copied from \`${supportModule}\`).` : '- No support module is declared in the target profile.',
    '- Harness files are protected: the verify gate rejects any edit or deletion.',
    '',
  ].join('\n');
}

function playwrightConfigMjs(): string {
  return [
    "import { defineConfig } from '@playwright/test';",
    '',
    'const WEB_URL = process.env.WEB_URL ?? "";',
    'const API_URL = process.env.API_URL ?? "";',
    '// A remote https target is reachable only through the per-run loopback',
    '// egress proxy passed in HTTPS_PROXY: the runner jail has no other route out.',
    'const PROXY_URL = process.env.HTTPS_PROXY ?? "";',
    'const proxy = PROXY_URL',
    '  ? (() => {',
    '      const u = new URL(PROXY_URL);',
    '      return {',
    '        server: `${u.protocol}//${u.host}`,',
    '        ...(u.username ? { username: decodeURIComponent(u.username) } : {}),',
    '        ...(u.password ? { password: decodeURIComponent(u.password) } : {}),',
    "        bypass: '127.0.0.1,localhost,::1',",
    '      };',
    '    })()',
    '  : undefined;',
    '',
    'export { API_URL, WEB_URL };',
    '',
    'export default defineConfig({',
    "  testDir: '.',",
    "  testMatch: '**/*.spec.ts',",
    '  workers: 1,',
    '  retries: 0,',
    '  timeout: 30000,',
    '  expect: { timeout: 5000 },',
    '  use: {',
    '    baseURL: WEB_URL,',
    '    headless: true,',
    '    ...(proxy ? { proxy } : {}),',
    "    screenshot: 'only-on-failure',",
    '  },',
    "  outputDir: process.env.PW_OUTPUT_DIR ?? '.mock-state/playwright-output',",
    '});',
    '',
  ].join('\n');
}

/** Beside every address a role reads: `spec_lint` and the cases gate refuse a copied one (loopback-origin.ts). */
const ADDRESS_NOTE =
  'The addresses in this file are where the target usually answers; a run can use others. No case or spec states or expects one: it says the configured API or web base URL, and a spec takes API_URL and WEB_URL.';

function envCapabilities(profile: TargetProfile): unknown {
  const policy = locatorPolicy(profile);
  const { testids, forbid } = policy.declared;
  // A declared list is shown as it is; otherwise the mode says where test ids come from.
  const showList = policy.testIds.mode === 'allowlist' || (policy.testIds.mode === 'app-facts' && testids.length > 0);
  const surfaces: Record<string, unknown> = {};
  for (const name of ['api', 'web'] as const) {
    const surface = profile.surfaces[name];
    surfaces[name] = surface.enabled
      ? { enabled: true, base_url: surface.base_url }
      : { enabled: false };
  }
  return {
    version: 2,
    project: profile.project,
    enabled_surfaces: enabledSurfaces(profile),
    surfaces,
    actors: Object.keys(profile.actors),
    locator_strategy: policy.strategy,
    locators: {
      strategy: policy.strategy,
      testids: showList ? testids : policy.testIds.mode,
      forbid,
    },
    open_testids: testids,
    support_module: profile.harness.support_module ?? null,
    note: `Runner-only actor credentials are injected into the runner jail; never read credential values in a spec file. ${ADDRESS_NOTE}`,
  };
}

function environmentJson(profile: TargetProfile): unknown {
  return {
    project: profile.project,
    environment: profile.target.environment,
    enabled_surfaces: enabledSurfaces(profile),
    surfaces: {
      api: {
        enabled: profile.surfaces.api.enabled,
        base_url: profile.surfaces.api.base_url,
      },
      web: {
        enabled: profile.surfaces.web.enabled,
        base_url: profile.surfaces.web.base_url,
      },
    },
    note: `Target environment and declared surfaces from the target profile. ${ADDRESS_NOTE}`,
  };
}

function appUrls(profile: TargetProfile): unknown {
  return {
    project: profile.project,
    api: profile.surfaces.api.base_url,
    web: profile.surfaces.web.base_url,
    enabled: {
      api: profile.surfaces.api.enabled,
      web: profile.surfaces.web.enabled,
    },
    routes: profile.target.routes ?? [],
    note: ADDRESS_NOTE,
  };
}

function appTestIds(profile: TargetProfile): { static: string[]; dynamic: string[] } {
  return { static: [...locatorPolicy(profile).declared.testids], dynamic: [] };
}

export type InitProjectOptions = {
  projectPath: string;
  workspaceDir: string;
  allowRemoteTarget?: boolean;
};

export function initProjectWorkspace(opts: InitProjectOptions): WorkspaceMeta {
  if (!opts || typeof opts !== 'object') throw new Error('initProjectWorkspace options are required');
  if (typeof opts.projectPath !== 'string' || opts.projectPath.trim() === '') {
    throw new Error('initProjectWorkspace requires a projectPath');
  }
  if (typeof opts.workspaceDir !== 'string' || opts.workspaceDir.trim() === '') {
    throw new Error('initProjectWorkspace requires a workspaceDir');
  }
  // Fail-closed validation before any path or workspace is touched.
  const profile = loadTargetProfile(opts.projectPath);
  // Non-loopback http always fails; remote https requires the flag and allowlist.
  assertTargetEgress(profile, { allowRemoteTarget: opts.allowRemoteTarget === true });

  const projectPathAbs = path.resolve(opts.projectPath);
  const projectRoot = path.dirname(projectPathAbs);
  assertNoSymlinkSegments(projectRoot, 'project directory', { allowMissing: false });
  const rootStat = fs.lstatSync(projectRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('project directory must be a real directory, not a symlink');
  }

  const ws = path.resolve(opts.workspaceDir);
  const ctrl = controlDirFor(ws);
  assertOutsideRepo(ws);
  assertOutsideRepo(ctrl);
  assertNoSymlinkSegments(ws, 'workspace', { allowMissing: true });
  assertNoSymlinkSegments(ctrl, 'control directory', { allowMissing: true });
  assertOutsideRepoReal(ws);
  assertOutsideRepoReal(ctrl);

  // Refuse to wipe a non-empty directory that is not a v2 workspace of ours.
  if (fs.existsSync(ws)) {
    if (!fs.statSync(ws).isDirectory()) throw new Error(`not a directory: ${ws}`);
    const existing = fs.readdirSync(ws);
    if (existing.length > 0 && !fs.existsSync(path.join(ctrl, 'meta.json'))) {
      throw new Error(`refusing to overwrite non-v2 directory: ${ws}`);
    }
  }
  if (fs.existsSync(ctrl)) {
    if (!fs.statSync(ctrl).isDirectory()) throw new Error(`not a directory: ${ctrl}`);
    const existing = fs.readdirSync(ctrl);
    if (existing.length > 0 && !fs.existsSync(path.join(ctrl, 'meta.json'))) {
      throw new Error(`refusing to overwrite non-v2 control directory: ${ctrl}`);
    }
  }
  if (fs.existsSync(ws)) fs.rmSync(ws, { recursive: true, force: true });
  if (fs.existsSync(ctrl)) fs.rmSync(ctrl, { recursive: true, force: true });

  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ctrl, { recursive: true });
  for (const rel of ['work/cases', 'work/automation', 'work/evidence', 'e2e/web', 'results', 'app-facts']) {
    fs.mkdirSync(path.join(ws, rel), { recursive: true });
  }

  try {
    // Resolve declared docs/designs/tickets and support module relative to the
    // project file, refusing symlinks or escapes outside the project root.
    const docs: string[] = [];
    const designs: string[] = [];
    const prefixes: Record<string, string> = {};
    const statuses: Record<string, SourceFreshness> = {};
    for (const [index, doc] of profile.sources.docs.entries()) {
      const source = resolveProjectFile(projectRoot, doc.path, `sources.docs[${index}]`);
      const baseName = path.basename(source);
      if (!/^[^.].*\.(?:md|txt)$/.test(baseName)) {
        throw new Error(`sources.docs[${index}]: source file ${doc.path} must end in .md or .txt`);
      }
      const category = doc.kind === 'design' ? 'designs' : 'docs';
      const relativeTarget = `${category}/${baseName}`;
      prefixes[relativeTarget] = doc.prefix;
      if (doc.status !== undefined) statuses[relativeTarget] = doc.status;
      if (category === 'designs') designs.push(source);
      else docs.push(source);
    }
    let ticketsFile: string | undefined;
    if (profile.sources.tickets) {
      ticketsFile = resolveProjectFile(projectRoot, profile.sources.tickets.path, 'sources.tickets');
      if (!/^[^.].*\.json$/.test(path.basename(ticketsFile))) {
        throw new Error(`sources.tickets: source file ${profile.sources.tickets.path} must end in .json`);
      }
    }

    let supportBytes: Buffer | null = null;
    if (profile.harness.support_module !== undefined) {
      const supportSource = resolveProjectFile(
        projectRoot,
        profile.harness.support_module,
        'harness.support_module',
      );
      const stat = fs.lstatSync(supportSource);
      if (stat.size > 2 * 1024 * 1024) throw new Error('harness.support_module exceeds 2 MiB');
      supportBytes = fs.readFileSync(supportSource);
    }

    const intake = intakeRequirements(ws, {
      mode: profile.sources.intake_mode,
      docs,
      designs,
      ...(ticketsFile === undefined ? {} : { ticketsFile }),
      prefixes,
      ...(Object.keys(statuses).length === 0 ? {} : { statuses }),
    });

    // Always provide the tracker file the engine reads, even without tickets.
    if (ticketsFile === undefined) {
      writeRegularFile(
        ws,
        'inputs/tracker/all-tickets.json',
        JSON.stringify({ tickets: [], active_sprints: [] }, null, 2) + '\n',
      );
    }
    // Ensure both intake document folders exist for declared roles.
    fs.mkdirSync(path.join(ws, 'inputs', 'docs'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'inputs', 'designs'), { recursive: true });

    writeRegularFile(ws, 'inputs/source-hierarchy.md', sourceHierarchy(profile));
    writeRegularFile(ws, 'inputs/environment.json', JSON.stringify(environmentJson(profile), null, 2) + '\n');
    writeRegularFile(ws, 'inputs/env-capabilities.json', JSON.stringify(envCapabilities(profile), null, 2) + '\n');
    writeRegularFile(ws, 'inputs/flows.md', projectFlowsMd());
    writeRegularFile(ws, 'app-facts/urls.json', JSON.stringify(appUrls(profile), null, 2) + '\n');
    writeRegularFile(ws, 'app-facts/testids.json', JSON.stringify(appTestIds(profile), null, 2) + '\n');

    // Project harness files: support module (when declared), README and the
    // clean Playwright config. The config uses only WEB_URL / API_URL.
    if (supportBytes !== null) {
      const target = path.join(ws, 'e2e', 'web', 'support.ts');
      assertNoWorkspaceSymlinkEscape(ws, [target]);
      fs.writeFileSync(target, supportBytes, { mode: 0o644 });
    }
    writeRegularFile(ws, 'e2e/web/README.md', readmeProjectNeutral(profile));
    writeRegularFile(ws, 'e2e/web/playwright.config.mjs', playwrightConfigMjs());

    if (profile.test_design.enforce === true) {
      writeRegularFile(ws, WORKSPACE_SKILL_GUIDE_PATH, renderWorkspaceSkillGuide());
    }

    // Verify the intake wrote the expected inventory; re-check it as a regular
    // file so a broken workspace never reports success.
    const inventoryBytes = readOptionalRegularFileBytes(ws, 'inputs/statement-inventory.json', { maxBytes: 64 * 1024 * 1024 });
    if (inventoryBytes === null) throw new Error('requirements intake did not write inputs/statement-inventory.json');
    if (intake.totalStatements === 0) throw new Error('requirements intake produced zero statements');

    const inputsDir = path.join(ws, 'inputs');
    const trackerHashes: Record<string, string> = {};
    for (const file of walkFiles(path.join(inputsDir, 'tracker'))) {
      const rel = path.relative(ws, file).split(path.sep).join('/');
      trackerHashes[rel] = sha(fs.readFileSync(file));
    }
    const protectedFileHashes: Record<string, string> = {};
    for (const rel of ['e2e/web/support.ts', 'e2e/web/README.md', 'e2e/web/playwright.config.mjs']) {
      const abs = path.join(ws, ...rel.split('/'));
      if (fs.existsSync(abs)) protectedFileHashes[rel] = sha(fs.readFileSync(abs));
    }
    const fpLines = walkFiles(inputsDir)
      .sort()
      .map((file) => `${sha(fs.readFileSync(file))}  ${path.relative(inputsDir, file).split(path.sep).join('/')}`);
    const inputsFingerprint = sha(fpLines.join('\n'));

    writeEffectiveProfile(ctrl, profile);
    const meta: WorkspaceMeta = {
      version: 2,
      mode: 'project',
      scenario: profile.project,
      clock: '',
      date: new Date().toISOString().slice(0, 10),
      workspaceDir: ws,
      controlDir: ctrl,
      trackerHashes,
      protectedFileHashes,
      inputsFingerprint,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(ctrl, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    return meta;
  } catch (error) {
    try {
      fs.rmSync(ws, { recursive: true, force: true });
    } catch { /* best effort */ }
    try {
      fs.rmSync(ctrl, { recursive: true, force: true });
    } catch { /* best effort */ }
    throw error;
  }
}
