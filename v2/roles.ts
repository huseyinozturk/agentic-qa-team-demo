// Loads and validates v2/roles.yaml (single source of truth) and generates
// per-role OpenCode permission configs deterministically so prompts and
// permissions never drift.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { SchemaName } from './schemas.ts';
import { PROTECTED_WEB_HARNESS_FILES } from './adapters/sandbox.ts';
import { relativeImportCandidates } from './orchestrator/mapping-ast.ts';
import { resolveRegularFile } from './orchestrator/safe-fs.ts';

export type ProviderId = 'opencode' | 'fake';
export type ModelFamily = string;
export type BillingMode = 'subscription' | 'api-capped';

export type BudgetSpec = {
  run_usd_cap: number;
  role_token_cap: number;
  job_turn_cap: number;
};

export type BudgetOverride = {
  run_usd_cap?: number;
  role_token_cap?: number;
  job_turn_cap?: number;
  role_usd_caps?: Record<string, number>;
};

export type EffectiveBudget = {
  run_usd_cap: number;
  role_token_cap: number;
  job_turn_cap: number;
  role_usd_caps: Record<string, number>;
  source: 'manifest' | 'budget-file' | 'cli-override';
};

export type RoleReads = string[] | { area: string[]; triage: string[] };
export type CredentialFilter = { model: string; billing: BillingMode };
export type McpConnection = { url: string; token: string; serverName?: string };

export const DEFAULT_OPENCODE_TIMEOUT_SECONDS = 900;

export type FallbackSpec = {
  provider: ProviderId;
  model: string;
  options?: Record<string, unknown>;
};

export type RoleSpec = {
  id: string;
  purpose: string;
  provider: ProviderId;
  model: string;
  model_family: ModelFamily;
  billing: BillingMode;
  usd_cap?: number;
  options?: Record<string, unknown>;
  fallback?: FallbackSpec;
  timeout_seconds?: number;
  sharded: 'none' | 'area';
  conditional: boolean;
  wake_when: string;
  max_retries: number;
  tools: string[];
  bash_allow: string[];
  mcp_tools: string[];
  writes: string[];
  output_schema: SchemaName;
  reads: RoleReads;
  gate: string;
};

export type RolesManifest = {
  version: number;
  defect_catalog_visible: boolean;
  opencode_timeout_seconds: number;
  budget: BudgetSpec;
  roles: Record<string, RoleSpec>;
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROLES_FILE = path.join(HERE, 'roles.yaml');

const VALID_PROVIDERS = new Set<string>(['opencode', 'fake']);
const VALID_ROLE_TOOLS = new Set<string>(['Read', 'Write', 'Edit']);
const VALID_SCHEMAS = new Set<string>([
  'watch',
  'strategy',
  'area-cases',
  'testability',
  'automation-area',
  'triage',
  'repair-proposals',
  'audit',
  'decisions',
]);
const KNOWN_MCP_TOOLS = new Set<string>([
  'spec_lint',
  'spec_list',
  'spec_run',
  'aria_snapshot',
  'source_get',
  'source_search',
  'tracker_search',
  'tracker_get_issue',
  'chat_history',
  'validate_output',
]);

const ORCHESTRATOR_ONLY_MCP_TOOLS = new Set(['tracker_search', 'tracker_get_issue', 'chat_history']);
const DOCUMENT_MCP_TOOLS = new Set(['source_get', 'source_search']);

function baseModelId(model: string): string {
  return model.trim().split('#')[0].toLowerCase();
}

export function isPlaceholderModel(model: string): boolean {
  return /^TODO_MODEL_/i.test(model.trim());
}

export function validateRolesManifest(raw: unknown): { ok: boolean; errors: string[]; manifest?: RolesManifest } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['roles manifest must be a YAML object'] };
  }
  const m = raw as Record<string, unknown>;
  if (m.version !== 2) errors.push('manifest.version must be 2');
  if (m.defect_catalog_visible !== false) errors.push('manifest.defect_catalog_visible must be false');

  const budgetRaw = m.budget;
  const budget = budgetRaw && typeof budgetRaw === 'object' && !Array.isArray(budgetRaw) ? (budgetRaw as Record<string, unknown>) : null;
  if (!budget) {
    errors.push('manifest.budget is required');
  }
  const budgetValue = (name: keyof BudgetSpec, requireInteger = false): number => {
    const value = budget?.[name];
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (requireInteger && !Number.isInteger(value))
    ) {
      errors.push(
        `manifest.budget.${name} must be a positive ${requireInteger ? 'integer' : 'finite number'}`,
      );
      return 0;
    }
    return value;
  };
  const validatedBudget: BudgetSpec = {
    run_usd_cap: budgetValue('run_usd_cap'),
    role_token_cap: budgetValue('role_token_cap', true),
    job_turn_cap: budgetValue('job_turn_cap', true),
  };

  let opencodeTimeoutSeconds = DEFAULT_OPENCODE_TIMEOUT_SECONDS;
  if (m.opencode_timeout_seconds !== undefined) {
    if (
      typeof m.opencode_timeout_seconds !== 'number' ||
      !Number.isFinite(m.opencode_timeout_seconds) ||
      m.opencode_timeout_seconds <= 0
    ) {
      errors.push('manifest.opencode_timeout_seconds must be a positive number');
    } else {
      opencodeTimeoutSeconds = Math.floor(m.opencode_timeout_seconds);
    }
  }

  if (!m.roles || typeof m.roles !== 'object' || Array.isArray(m.roles)) {
    return { ok: false, errors: [...errors, 'manifest.roles must be an object'] };
  }

  const roles: Record<string, RoleSpec> = {};
  for (const [id, entry] of Object.entries(m.roles as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`role ${id} must be an object`);
      continue;
    }
    const r = entry as Record<string, unknown>;
    if (typeof r.purpose !== 'string' || !r.purpose.trim()) errors.push(`role ${id}: purpose is required`);
    if (typeof r.provider !== 'string' || !VALID_PROVIDERS.has(r.provider)) {
      errors.push(`role ${id}: invalid provider ${String(r.provider)}`);
    }
    if (typeof r.model !== 'string' || !r.model.trim()) errors.push(`role ${id}: model is required`);
    if (typeof r.model_family !== 'string' || !r.model_family.trim()) {
      errors.push(`role ${id}: model_family is required`);
    }
    if (r.billing !== 'subscription' && r.billing !== 'api-capped') {
      errors.push(`role ${id}: invalid billing ${String(r.billing)} (must be subscription or api-capped)`);
    }
    if (
      r.usd_cap !== undefined &&
      (typeof r.usd_cap !== 'number' || !Number.isFinite(r.usd_cap) || r.usd_cap <= 0)
    ) {
      errors.push(`role ${id}: usd_cap must be a positive finite number`);
    }
    if (r.billing === 'subscription' && r.usd_cap !== undefined) {
      errors.push(`role ${id}: usd_cap is only allowed for api-capped roles`);
    }
    if (r.billing === 'api-capped' && (typeof r.usd_cap !== 'number' || !Number.isFinite(r.usd_cap) || r.usd_cap <= 0)) {
      errors.push(`role ${id}: api-capped roles require a positive finite usd_cap`);
    }
    if (
      r.timeout_seconds !== undefined &&
      (typeof r.timeout_seconds !== 'number' || !Number.isFinite(r.timeout_seconds) || r.timeout_seconds <= 0)
    ) {
      errors.push(`role ${id}: timeout_seconds must be a positive number`);
    }
    if (r.sharded !== 'none' && r.sharded !== 'area') errors.push(`role ${id}: sharded must be none or area`);
    if (typeof r.conditional !== 'boolean') errors.push(`role ${id}: conditional must be boolean`);
    if (typeof r.wake_when !== 'string' || !r.wake_when.trim()) errors.push(`role ${id}: wake_when is required`);
    if (typeof r.max_retries !== 'number' || r.max_retries < 0 || r.max_retries > 5) {
      errors.push(`role ${id}: max_retries must be 0..5`);
    }
    if (!Array.isArray(r.tools) || r.tools.length === 0) errors.push(`role ${id}: tools must be non-empty`);
    else for (const tool of r.tools) {
      if (typeof tool !== 'string' || !VALID_ROLE_TOOLS.has(tool)) {
        errors.push(`role ${id}: invalid tool ${String(tool)} (must be Read, Write, or Edit)`);
      }
    }
    if (!Array.isArray(r.bash_allow)) errors.push(`role ${id}: bash_allow must be an array`);
    if (!Array.isArray(r.mcp_tools)) errors.push(`role ${id}: mcp_tools must be an array`);
    else {
      for (const tool of r.mcp_tools) {
        if (typeof tool !== 'string' || !KNOWN_MCP_TOOLS.has(tool)) {
          errors.push(`role ${id}: unknown MCP tool ${String(tool)}`);
        }
        if (typeof tool === 'string' && ORCHESTRATOR_ONLY_MCP_TOOLS.has(tool)) {
          errors.push(`orchestrator-only MCP tool ${tool} cannot be granted to agent role ${id}`);
        }
        if (typeof tool === 'string' && DOCUMENT_MCP_TOOLS.has(tool) && id !== 'analyst' && id !== 'auditor') {
          errors.push(`MCP tool ${tool} can only be granted to analyst or auditor (role ${id})`);
        }
      }
    }
    const rawReads = r.reads;
    const isScopedReads =
      rawReads !== null &&
      typeof rawReads === 'object' &&
      !Array.isArray(rawReads);
    const readLists: unknown[][] = isScopedReads
      ? [
          (rawReads as Record<string, unknown>).area as unknown[],
          (rawReads as Record<string, unknown>).triage as unknown[],
        ]
      : [rawReads as unknown[]];
    const invalidRead = (value: unknown): boolean => {
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        path.isAbsolute(value) ||
        /^[A-Za-z]:[\\/]/.test(value)
      ) {
        return true;
      }
      const segments = value.split(/[\\/]+/);
      return segments.some((segment) => segment === '..');
    };
    const scopedKeys =
      isScopedReads && rawReads && typeof rawReads === 'object'
        ? Object.keys(rawReads as Record<string, unknown>)
        : [];
    if (
      (isScopedReads && scopedKeys.some((key) => key !== 'area' && key !== 'triage')) ||
      (isScopedReads && readLists.some((list) => !Array.isArray(list) || list.length === 0)) ||
      (!isScopedReads && (!Array.isArray(readLists[0]) || readLists[0].length === 0)) ||
      readLists.some((list) => !Array.isArray(list) || list.some(invalidRead))
    ) {
      errors.push(`role ${id}: reads must be a non-empty array or scoped non-empty arrays of workspace-relative paths/globs`);
    }
    if (!Array.isArray(r.writes) || r.writes.length === 0) errors.push(`role ${id}: writes must be non-empty`);
    if (typeof r.output_schema !== 'string' || !VALID_SCHEMAS.has(r.output_schema)) {
      errors.push(`role ${id}: invalid output_schema ${String(r.output_schema)}`);
    }
    if (typeof r.gate !== 'string' || !r.gate.trim()) errors.push(`role ${id}: gate is required`);

    const tools = Array.isArray(r.tools) ? (r.tools as string[]) : [];
    const bashAllow = Array.isArray(r.bash_allow) ? (r.bash_allow as string[]) : [];
    const mcpTools = Array.isArray(r.mcp_tools) ? (r.mcp_tools as string[]) : [];
    const reads: RoleReads = isScopedReads
      ? {
          area: (rawReads as { area: string[] }).area,
          triage: (rawReads as { triage: string[] }).triage,
        }
      : (rawReads as string[]);
    const hasBash = tools.includes('Bash');

    if (hasBash) errors.push(`role ${id}: Bash is forbidden for all roles; use broker MCP tools`);
    if (bashAllow.length > 0) errors.push(`role ${id}: bash_allow must be empty`);
    if (id === 'automation-api' && mcpTools.includes('aria_snapshot')) {
      errors.push('role automation-api: aria_snapshot is only allowed on automation-web');
    }

    roles[id] = {
      id,
      purpose: String(r.purpose ?? ''),
      provider: r.provider as ProviderId,
      model: String(r.model ?? ''),
      model_family: String(r.model_family ?? ''),
      billing: r.billing as BillingMode,
      usd_cap: typeof r.usd_cap === 'number' ? r.usd_cap : undefined,
      options: (r.options as Record<string, unknown> | undefined) ?? undefined,
      fallback: r.fallback as FallbackSpec | undefined,
      timeout_seconds: typeof r.timeout_seconds === 'number' ? Math.floor(r.timeout_seconds) : undefined,
      sharded: r.sharded as 'none' | 'area',
      conditional: Boolean(r.conditional),
      wake_when: String(r.wake_when ?? ''),
      max_retries: Number(r.max_retries ?? 0),
      tools,
      bash_allow: bashAllow,
      mcp_tools: mcpTools,
      writes: (r.writes as string[]) ?? [],
      output_schema: r.output_schema as SchemaName,
      reads,
      gate: String(r.gate ?? ''),
    };
  }

  // Cross-model invariant: the independent auditor must use a DIFFERENT model
  // from the spec writers (automation-api, automation-web) and upstream producers.
  const auditor = roles['auditor'];
  if (auditor) {
    const auditorModel = baseModelId(auditor.model);
    for (const producerId of ['automation-api', 'automation-web', 'analyst', 'strategist'] as const) {
      const producer = roles[producerId];
      if (producer && baseModelId(producer.model) === auditorModel) {
        errors.push(
          `cross-model invariant violated: auditor (${auditor.model}) must use a different model from ${producerId} (${producer.model})`,
        );
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    manifest: {
      version: 2,
      defect_catalog_visible: false,
      opencode_timeout_seconds: opencodeTimeoutSeconds,
      budget: validatedBudget,
      roles,
    },
  };
}

export function resolveRoleReads(
  role: RoleSpec,
  ctx: { area?: string; date?: string; scope?: 'area' | 'triage' } = {},
): string[] {
  const reads =
    !Array.isArray(role.reads) && (ctx.scope === 'triage' || ctx.area === 'triage')
      ? role.reads.triage
      : !Array.isArray(role.reads) && (ctx.scope === 'area' || role.id === 'auditor')
        ? role.reads.area
        : Array.isArray(role.reads)
          ? role.reads
          : role.reads.area;
  return reads.map((read) => {
    let resolved = read;
    if (ctx.date !== undefined) resolved = resolved.replaceAll('<date>', ctx.date);
    if (ctx.area !== undefined) resolved = resolved.replaceAll('<area>', ctx.area);
    return resolved;
  });
}

export function resolveRoleWrites(
  role: RoleSpec,
  ctx: { area?: string; date?: string } = {},
): string[] {
  return role.writes.map((write) => {
    let resolved = write;
    if (ctx.date !== undefined) resolved = resolved.replaceAll('<date>', ctx.date);
    if (ctx.area !== undefined) resolved = resolved.replaceAll('<area>', ctx.area);
    return resolved;
  });
}

function workspaceRelativePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\/+/, '');
}

function pathInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function safeWorkspaceTarget(workspaceDir: string, relative: string): string | null {
  const root = fs.realpathSync(workspaceDir);
  const lexical = path.resolve(root, relative);
  if (!pathInside(root, lexical)) return null;
  try {
    const real = fs.realpathSync(lexical);
    return pathInside(root, real) ? real : null;
  } catch {
    return lexical;
  }
}

export function mappingSpecPaths(workspaceDir: string, area: string): string[] {
  const references = new Set<string>();
  const wsRoot = fs.realpathSync(workspaceDir);
  for (const extension of ['md', 'json']) {
    const rel = path.join('work', 'mapping', `${area}.${extension}`);
    const safeFile = safeWorkspaceTarget(workspaceDir, rel);
    if (!safeFile || !fs.existsSync(safeFile) || !fs.statSync(safeFile).isFile()) continue;
    let text = '';
    try {
      text = fs.readFileSync(safeFile, 'utf8');
    } catch {
      continue;
    }
    for (const match of text.matchAll(/e2e\/web\/([a-z0-9-]+\.spec\.ts)/g)) {
      references.add(`e2e/web/${match[1]}`);
    }
  }
  const webRoot = path.join(wsRoot, 'e2e', 'web');
  return [...references]
    .sort()
    .filter((relative) => {
      const target = safeWorkspaceTarget(workspaceDir, relative);
      return target !== null && pathInside(webRoot, target) && fs.existsSync(target) && fs.statSync(target).isFile();
    });
}

function expandWorkspaceTargets(
  workspaceDir: string,
  values: string[],
): { subpaths: string[]; literals: string[] } {
  const subpaths = new Set<string>();
  const literals = new Set<string>();
  for (const raw of values) {
    if (raw.includes('*')) {
      const parent = raw.slice(0, Math.max(raw.lastIndexOf('/'), 0)).replace(/\/$/, '');
      const target = safeWorkspaceTarget(workspaceDir, parent || '.');
      if (target) subpaths.add(target);
      continue;
    }
    const isDirectory = raw.endsWith('/');
    const relative = workspaceRelativePath(raw.replace(/\/$/, ''));
    const target = safeWorkspaceTarget(workspaceDir, relative);
    if (!target) continue;
    if (isDirectory) subpaths.add(target);
    else literals.add(target);
  }
  return { subpaths: [...subpaths].sort(), literals: [...literals].sort() };
}

export type ShardReadScope = {
  readSubpaths: string[];
  readLiterals: string[];
  mappedSpecs: string[];
  mappedHelpers: string[];
};

export function resolveShardReadScope(
  workspaceDir: string,
  role: RoleSpec,
  ctx: { area?: string; date?: string; scope?: 'area' | 'triage' } = {},
): ShardReadScope {
  const reads = resolveRoleReads(role, ctx);
  const regularReads = reads.filter((read) => read !== 'e2e/web/<specs-from-area-mapping>');
  const expanded = expandWorkspaceTargets(workspaceDir, regularReads);
  const ownWrites = expandWorkspaceTargets(workspaceDir, resolveRoleWrites(role, ctx));
  const mappedSpecs =
    role.id === 'auditor' && ctx.area && ctx.area !== 'triage'
      ? mappingSpecPaths(workspaceDir, ctx.area)
      : [];
  // buildAuditorPrompt lets the area auditor open helper files imported by a
  // mapped spec. They are granted one by one, strictly inside e2e/web, so the
  // read scope never widens to another area's specs.
  const mappedHelpers = mappingHelperPaths(workspaceDir, mappedSpecs);
  const mappedTargets = [...mappedSpecs, ...mappedHelpers]
    .map((relative) => safeWorkspaceTarget(workspaceDir, relative))
    .filter((target): target is string => target !== null);
  return {
    readSubpaths: [...new Set([...expanded.subpaths, ...ownWrites.subpaths])].sort(),
    readLiterals: [...new Set([...expanded.literals, ...ownWrites.literals, ...mappedTargets])].sort(),
    mappedSpecs,
    mappedHelpers,
  };
}

export function resolveShardWriteScope(
  workspaceDir: string,
  role: RoleSpec,
  ctx: { area?: string; date?: string } = {},
): { writeSubpaths: string[]; writeLiterals: string[] } {
  const expanded = expandWorkspaceTargets(workspaceDir, resolveRoleWrites(role, ctx));
  return { writeSubpaths: expanded.subpaths, writeLiterals: expanded.literals };
}

// Explicit Day 10 name: role write scopes are the same jail scope used by
// sharded jobs, but this alias makes the permission contract discoverable.
export const resolveRoleWriteScope = resolveShardWriteScope;

export function loadRolesManifest(file = DEFAULT_ROLES_FILE): RolesManifest {
  const raw = YAML.parse(fs.readFileSync(file, 'utf8'));
  const res = validateRolesManifest(raw);
  if (!res.ok || !res.manifest) {
    throw new Error(`invalid roles manifest (${file}):\n- ${res.errors.join('\n- ')}`);
  }
  return res.manifest;
}

// Generates a strict OpenCode native permission config (`OPENCODE_CONFIG_CONTENT`)
// directly from a RoleSpec.
export function buildOpenCodePermissions(
  role: RoleSpec,
  area?: string,
  mcp?: McpConnection,
  scope?: { mappedSpecs?: string[]; mappedHelpers?: string[] },
): { permission: Record<string, unknown>; mcp?: Record<string, unknown> } {
  const writeRules: Record<string, 'allow' | 'deny'> = { '*': 'deny' };
  for (const w of resolveRoleWrites(role, { area })) {
    const resolved = w.replaceAll('<area>', '*');
    const pattern = resolved.endsWith('/') ? `${resolved}**` : resolved;
    writeRules[pattern] = 'allow';
  }
  const allowsWebWrites = Object.keys(writeRules).some((pattern) => pattern === 'e2e/web/**' || pattern.startsWith('e2e/web/'));
  if (allowsWebWrites) {
    // Added after the e2e/web allow: OpenCode applies the last matching rule.
    for (const rel of PROTECTED_WEB_HARNESS_FILES) writeRules[rel] = 'deny';
  }

  const readRules: Record<string, 'allow' | 'deny'> = {
    '*': 'deny',
    '*.env': 'deny',
    '*.env.*': 'deny',
    'node_modules/**': 'deny',
  };
  for (const read of resolveRoleReads(role, { area })) {
    if (read === 'e2e/web/<specs-from-area-mapping>') {
      for (const spec of [...(scope?.mappedSpecs ?? []), ...(scope?.mappedHelpers ?? [])]) {
        readRules[spec] = 'allow';
      }
      continue;
    }
    const resolved = read.replaceAll('<area>', area ?? '*').replaceAll('<date>', '*');
    if (resolved.endsWith('/')) {
      readRules[resolved.slice(0, -1)] = 'allow';
      readRules[`${resolved}**`] = 'allow';
    } else {
      readRules[resolved] = 'allow';
    }
  }
  for (const write of resolveRoleWrites(role, { area })) {
    const resolved = write.replaceAll('<area>', area ?? '*');
    if (resolved.endsWith('/')) {
      readRules[resolved.slice(0, -1)] = 'allow';
      readRules[`${resolved}**`] = 'allow';
    } else {
      readRules[resolved] = 'allow';
    }
  }

  const permission: Record<string, unknown> = {
    '*': 'deny',
    external_directory: 'deny',
    read: readRules,
    list: 'allow',
    glob: 'allow',
    grep: 'allow',
    write: writeRules,
    // OpenCode's write, edit and patch tools all ask for the `edit`
    // permission (there is no separate `write` permission in OpenCode 2.4.3),
    // so `edit` must carry the path-scoped write rules for every role, also
    // for roles whose `tools` list only Read/Write: denying it would stop
    // them writing their own output file.
    edit: writeRules,
    bash: 'deny',
    skill: 'deny',
    webfetch: 'deny',
    websearch: 'deny',
    browser: 'deny',
    task: 'deny',
  };
  if (role.mcp_tools.length > 0) {
    const mcpRules: Record<string, 'allow' | 'deny'> = { 'qa-bench_*': 'deny' };
    for (const tool of role.mcp_tools) mcpRules[`qa-bench_${tool}`] = 'allow';
    Object.assign(permission, mcpRules);
  }
  const result: { permission: Record<string, unknown>; mcp?: Record<string, unknown> } = { permission };
  if (role.mcp_tools.length > 0 && mcp) {
    result.mcp = {
      [mcp.serverName ?? 'qa-bench']: {
        type: 'remote',
        url: mcp.url,
        headers: { Authorization: `Bearer ${mcp.token}` },
        enabled: true,
      },
    };
  }
  return result;
}

const RELATIVE_IMPORT_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"]+|\.{1,2})['"]/g;

/**
 * The e2e/web files an area auditor shard can read, and so may cite in a
 * `spec:` target: the specs its own mapping names, the helpers they import
 * (`mappingHelperPaths`), and the role's fixed e2e/web reads such as
 * `e2e/web/support.ts`. checkAuditGate uses this list, so the gate accepts
 * exactly what the shard's jail lets it open, and nothing from another area.
 */
export function auditorAreaWebFiles(
  workspaceDir: string,
  area: string,
  role: RoleSpec = loadRolesManifest().roles.auditor,
): string[] {
  const specs = mappingSpecPaths(workspaceDir, area);
  const fixed = resolveRoleReads(role, { area, scope: 'area' }).filter(
    (read) => read.startsWith('e2e/web/') && !read.endsWith('/') && !read.includes('<'),
  );
  return [...new Set([...specs, ...mappingHelperPaths(workspaceDir, specs), ...fixed])].sort();
}

const SPEC_FILE_RE = /\.spec\.[cm]?[jt]sx?$/;

/**
 * The workspace-confined helper files that the given specs import, directly or
 * through other helpers. This mirrors `buildAuditorPrompt` ("open referenced
 * spec/helper files") without granting `e2e/web/` as a whole:
 * - only strict regular files inside `e2e/web/` are granted; a symlink in any
 *   segment (the file or a folder on its path) is refused, never followed;
 * - another spec file is never a helper, so an import (or a link) cannot open
 *   another area's spec;
 * - each import grants the first candidate that exists and is not a folder,
 *   the file Playwright's resolver loads (`relativeImportCandidates`); when
 *   that candidate is refused, nothing is granted for the import;
 * - an import cycle ends, since every file is read at most once.
 */
export function mappingHelperPaths(workspaceDir: string, specPaths: string[]): string[] {
  if (specPaths.length === 0) return [];
  let wsRoot: string;
  try {
    wsRoot = fs.realpathSync(workspaceDir);
  } catch {
    return [];
  }
  const webRoot = path.join(wsRoot, 'e2e', 'web');
  const specs = new Set(specPaths);
  const helpers = new Set<string>();
  const seen = new Set<string>();
  const queue = specPaths
    .map((relative) => resolveRegularFile(wsRoot, relative))
    .filter((target): target is string => target !== null);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    let text: string;
    try {
      text = fs.readFileSync(current, 'utf8');
    } catch {
      continue;
    }
    for (const match of text.matchAll(RELATIVE_IMPORT_RE)) {
      for (const candidate of relativeImportCandidates(current, match[1])) {
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(candidate);
        } catch {
          continue; // missing: Playwright tries the next candidate too
        }
        if (stat.isDirectory()) continue; // falls through to <dir>/index.*
        const relative = path.relative(wsRoot, candidate).split(path.sep).join('/');
        const target = pathInside(webRoot, candidate) ? resolveRegularFile(wsRoot, relative) : null;
        if (target && !SPEC_FILE_RE.test(relative) && !specs.has(relative) && !helpers.has(relative)) {
          helpers.add(relative);
          queue.push(target);
        }
        break; // the first existing candidate is what Playwright loads
      }
    }
  }
  return [...helpers].sort();
}
