// Loads and validates v2/roles.yaml (single source of truth) and generates
// per-role OpenCode permission configs deterministically so prompts and
// permissions never drift.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { SchemaName } from './schemas.ts';
import { PROTECTED_WEB_HARNESS_FILES } from './adapters/sandbox.ts';
import { extractRelativeModuleSpecifiersAst, relativeImportCandidates } from './orchestrator/mapping-ast.ts';
import { resolveRegularFile } from './orchestrator/safe-fs.ts';
import {
  validateTargetProfile,
  VALID_ROLE_IDS,
  type BillingMode,
  type ModelPrice,
  type ProviderDriver,
  type TargetProfile,
  type TargetProfileProvider,
  type TargetProfileRoleOverride,
} from './profile.ts';

export type { BillingMode, ModelPrice, ProviderDriver };
export type ProviderId = string;
export type ModelFamily = string;

/** Built-in provider aliases accepted without a profile provider entry. */
export const BUILTIN_PROVIDER_IDS = [
  'opencode',
  'fake',
  'anthropic',
  'openai',
  'gemini',
  'openai-compatible',
] as const;
const BUILTIN_PROVIDER_SET = new Set<string>(BUILTIN_PROVIDER_IDS);
const NATIVE_DRIVER_IDS = new Set<string>(['anthropic', 'openai', 'gemini', 'openai-compatible']);

export const DEFAULT_NATIVE_BASE_URLS: Record<string, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com',
};

export const DEFAULT_NATIVE_API_KEY_ENVS: Record<string, string> = {
  anthropic: 'QA_KEY_ANTHROPIC',
  openai: 'QA_KEY_OPENAI',
  gemini: 'QA_KEY_GEMINI',
};

/**
 * The fully merged provider configuration handed to an adapter job. The API
 * key value is never stored here: `resolveApiKey` reads the role's own
 * `QA_KEY_*` environment variable lazily at call time.
 */
export type ResolvedProviderConfig = {
  alias: string;
  driver: ProviderDriver | 'fake';
  base_url?: string;
  api_key_env?: string;
  billing?: BillingMode;
  headers?: Record<string, string>;
  resolveApiKey?: () => string | undefined;
};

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
  model_family?: string;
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

const VALID_PROVIDERS = new Set<string>(BUILTIN_PROVIDER_IDS);
const VALID_BILLING_MODES = new Set<string>(['subscription', 'api-capped', 'self-hosted']);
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

function normalizeFamily(family: string | undefined): string {
  return (family ?? '').trim().toLowerCase();
}

type RoleIdentity = { label: string; model: string; family: string };

/** The model id without a gateway prefix: `opencode-go/gpt-x` -> `gpt-x`. */
function modelTail(model: string): string {
  const base = baseModelId(model);
  return base.slice(base.lastIndexOf('/') + 1);
}

function sameModel(a: string, b: string): boolean {
  if (!a || !b) return false;
  return baseModelId(a) === baseModelId(b) || modelTail(a) === modelTail(b);
}

function roleIdentities(role: RoleSpec): RoleIdentity[] {
  const identities: RoleIdentity[] = [
    { label: role.id, model: role.model, family: normalizeFamily(role.model_family) },
  ];
  if (role.fallback) {
    identities.push({
      label: `${role.id} fallback`,
      model: role.fallback.model,
      family: normalizeFamily(
        role.fallback.model_family ??
          (role.fallback.provider === 'anthropic' || role.fallback.provider === 'openai' || role.fallback.provider === 'gemini'
            ? role.fallback.provider
            : undefined),
      ),
    });
  }
  return identities;
}

/**
 * Cross-model invariant: the independent auditor (its primary model and any
 * fallback) must use a different model id AND a different model family
 * (case-insensitive) from strategist, analyst, automation-api and
 * automation-web (primary or fallback). Returns violation messages.
 */
export function auditorFamilyViolations(roles: Record<string, RoleSpec>): string[] {
  const auditor = roles['auditor'];
  if (!auditor) return [];
  const producers = ['automation-api', 'automation-web', 'analyst', 'strategist', 'triage-drafter'] as const;
  const auditorIds = roleIdentities(auditor);
  const violations: string[] = [];
  // A fallback whose family can be neither declared nor inferred from its
  // driver cannot be checked, so it fails closed instead of being skipped.
  for (const identity of auditorIds) {
    if (!identity.family) {
      violations.push(`cross-model invariant violated: ${identity.label} (${identity.model}) has no model_family; declare one so the auditor invariant can be checked`);
    }
  }
  for (const producerId of producers) {
    const producer = roles[producerId];
    if (!producer) continue;
    for (const producerIdn of roleIdentities(producer)) {
      if (!producerIdn.family) {
        violations.push(`cross-model invariant violated: ${producerIdn.label} (${producerIdn.model}) has no model_family; declare one so the auditor invariant can be checked`);
      }
      for (const auditorIdn of auditorIds) {
        if (sameModel(auditorIdn.model, producerIdn.model)) {
          violations.push(
            `cross-model invariant violated: ${auditorIdn.label} (${auditorIdn.model}) must use a different model from ${producerIdn.label} (${producerIdn.model})`,
          );
        }
        if (auditorIdn.family && producerIdn.family && auditorIdn.family === producerIdn.family) {
          violations.push(
            `cross-model invariant violated: ${auditorIdn.label} model family "${auditorIdn.family}" must differ from ${producerIdn.label} (${producerIdn.family})`,
          );
        }
      }
    }
  }
  return [...new Set(violations)];
}

function privateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  if (octets.some((value) => value > 255)) return false;
  if (octets[0] === 10) return true;
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  return false;
}

export function isPrivateOrLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username !== '' || url.password !== '') return false;
    return privateOrLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

export function priceForModel(prices: Record<string, ModelPrice>, model: string): ModelPrice | undefined {
  const trimmed = model.trim();
  return prices[trimmed] ?? prices[baseModelId(trimmed)];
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
    if (typeof r.billing !== 'string' || !VALID_BILLING_MODES.has(r.billing)) {
      errors.push(`role ${id}: invalid billing ${String(r.billing)} (must be subscription, api-capped or self-hosted)`);
    }
    if (
      r.usd_cap !== undefined &&
      (typeof r.usd_cap !== 'number' || !Number.isFinite(r.usd_cap) || r.usd_cap <= 0)
    ) {
      errors.push(`role ${id}: usd_cap must be a positive finite number`);
    }
    if (r.billing !== 'api-capped' && r.usd_cap !== undefined) {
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

    let validatedFallback: FallbackSpec | undefined;
    if (r.fallback !== undefined) {
      if (!r.fallback || typeof r.fallback !== 'object' || Array.isArray(r.fallback)) {
        errors.push(`role ${id}: fallback must be an object`);
      } else {
        const fb = r.fallback as Record<string, unknown>;
        let fbOk = true;
        if (typeof fb.provider !== 'string' || !VALID_PROVIDERS.has(fb.provider)) {
          errors.push(`role ${id}: fallback provider is invalid ${String(fb.provider)}`);
          fbOk = false;
        }
        if (typeof fb.model !== 'string' || !fb.model.trim()) {
          errors.push(`role ${id}: fallback model is required`);
          fbOk = false;
        }
        if (fb.model_family !== undefined && (typeof fb.model_family !== 'string' || !fb.model_family.trim())) {
          errors.push(`role ${id}: fallback model_family must be a non-empty string`);
          fbOk = false;
        }
        if (fb.options !== undefined && (!fb.options || typeof fb.options !== 'object' || Array.isArray(fb.options))) {
          errors.push(`role ${id}: fallback options must be an object`);
          fbOk = false;
        }
        if (fbOk) {
          validatedFallback = {
            provider: fb.provider as ProviderId,
            model: fb.model as string,
            ...(fb.model_family === undefined ? {} : { model_family: fb.model_family as string }),
            ...(fb.options === undefined ? {} : { options: fb.options as Record<string, unknown> }),
          };
        }
      }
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
      fallback: validatedFallback,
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

  // Cross-model invariant: the independent auditor (primary and every
  // fallback) must use a DIFFERENT model id and model family from the spec
  // writers (automation-api, automation-web) and upstream producers.
  for (const violation of auditorFamilyViolations(roles)) errors.push(violation);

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

export type MergeProfileModelsResult =
  | {
      ok: true;
      manifest: RolesManifest;
      providers: Record<string, ResolvedProviderConfig>;
      prices: Record<string, ModelPrice>;
      auditorWaiver?: string;
    }
  | { ok: false; errors: string[] };

/**
 * Merge `profile.models` into the base roles manifest fail-closed. Every
 * provider alias used by a role (or its fallback) must resolve to a built-in
 * provider or a strict profile provider entry. `api-capped` native roles
 * require a positive usd_cap and a price-table entry; `self-hosted` roles
 * require a loopback or RFC1918 private base_url. The auditor cross-family
 * invariant is checked on both model ids and model families for the primary
 * and every fallback, and is only waived by a valid `models.policy.waiver_reason`.
 */
export function mergeProfileModels(
  baseManifest: RolesManifest,
  profile?: TargetProfile,
): MergeProfileModelsResult {
  const errors: string[] = [];
  let activeProfile: TargetProfile | undefined;
  if (profile !== undefined) {
    const validation = validateTargetProfile(profile);
    if ('errors' in validation) return { ok: false, errors: validation.errors };
    activeProfile = validation.profile;
  }
  const roles = structuredClone(baseManifest.roles) as Record<string, RoleSpec>;
  const profileProviders = activeProfile?.models?.providers ?? {};
  const prices: Record<string, ModelPrice> = {};
  for (const [modelId, price] of Object.entries(activeProfile?.models?.prices ?? {})) {
    prices[modelId] = { ...price };
  }
  const resolvedProviders = new Map<string, ResolvedProviderConfig>();

  const buildKeyResolver = (apiKeyEnv: string | undefined): (() => string | undefined) | undefined => {
    if (apiKeyEnv === undefined) return undefined;
    return () => {
      const raw = process.env[apiKeyEnv];
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
  };

  const resolveProvider = (alias: string, where: string): ResolvedProviderConfig | null => {
    const existing = resolvedProviders.get(alias);
    if (existing) return existing;
    const entry: TargetProfileProvider | undefined = profileProviders[alias];
    if (entry) {
      const driver = entry.driver;
      const baseUrl =
        entry.base_url ??
        (driver === 'anthropic' || driver === 'openai' || driver === 'gemini' ? DEFAULT_NATIVE_BASE_URLS[driver] : undefined);
      if (driver === 'openai-compatible' && !baseUrl) {
        errors.push(`${where}: provider "${alias}" (openai-compatible) requires base_url`);
        return null;
      }
      const apiKeyEnv =
        entry.api_key_env ??
        (driver === 'anthropic' || driver === 'openai' || driver === 'gemini' ? DEFAULT_NATIVE_API_KEY_ENVS[driver] : undefined);
      const config: ResolvedProviderConfig = {
        alias,
        driver,
        ...(baseUrl === undefined ? {} : { base_url: baseUrl }),
        ...(apiKeyEnv === undefined ? {} : { api_key_env: apiKeyEnv }),
        ...(entry.billing === undefined ? {} : { billing: entry.billing }),
        ...(entry.headers === undefined ? {} : { headers: { ...entry.headers } }),
        ...(apiKeyEnv === undefined ? {} : { resolveApiKey: buildKeyResolver(apiKeyEnv) }),
      };
      resolvedProviders.set(alias, config);
      return config;
    }
    if (alias === 'opencode' || alias === 'fake') {
      const config: ResolvedProviderConfig = { alias, driver: alias };
      resolvedProviders.set(alias, config);
      return config;
    }
    if (alias === 'openai-compatible') {
      errors.push(`${where}: provider "openai-compatible" requires a profile models.providers entry with base_url`);
      return null;
    }
    if (alias in DEFAULT_NATIVE_BASE_URLS) {
      const apiKeyEnv = DEFAULT_NATIVE_API_KEY_ENVS[alias];
      const config: ResolvedProviderConfig = {
        alias,
        driver: alias as ProviderDriver,
        base_url: DEFAULT_NATIVE_BASE_URLS[alias],
        api_key_env: apiKeyEnv,
        resolveApiKey: buildKeyResolver(apiKeyEnv),
      };
      resolvedProviders.set(alias, config);
      return config;
    }
    errors.push(`${where}: unknown provider "${alias}" (not built-in and not defined in profile models.providers)`);
    return null;
  };

  const checkNativeFallback = (
    roleId: string,
    billing: BillingMode,
    fbProvider: ResolvedProviderConfig,
    fbModel: string,
  ): void => {
    if (fbProvider.driver === 'opencode' || fbProvider.driver === 'fake') return;
    // The fallback inherits the role's billing, so it needs the same bound on
    // native spend as a primary model.
    if (billing === 'subscription') {
      errors.push(
        `role ${roleId}: fallback on native provider "${fbProvider.alias}" (${fbProvider.driver}) cannot use subscription billing; use api-capped or self-hosted`,
      );
    }
    if (billing === 'api-capped' && !priceForModel(prices, fbModel)) {
      errors.push(`role ${roleId}: api-capped fallback model "${fbModel}" requires a price table entry`);
    }
    if (billing === 'self-hosted' && !isPrivateOrLoopbackBaseUrl(fbProvider.base_url)) {
      errors.push(
        `role ${roleId}: self-hosted fallback requires a loopback or RFC1918 private base_url on provider "${fbProvider.alias}"`,
      );
    }
  };

  for (const roleId of VALID_ROLE_IDS) {
    const role = roles[roleId];
    if (!role) continue;
    const override: TargetProfileRoleOverride | undefined = activeProfile?.models?.roles?.[roleId];
    const providerAlias = override?.provider ?? role.provider;
    const providerConfig = resolveProvider(providerAlias, `role ${roleId}`);
    if (!providerConfig) continue;
    const model = override?.model ?? role.model;
    if (!model || !model.trim()) {
      errors.push(`role ${roleId}: model is required`);
      continue;
    }
    const family = override?.model_family ?? role.model_family;
    if (!family || !family.trim()) {
      errors.push(`role ${roleId}: model_family is required`);
      continue;
    }
    const billing = (override?.billing ?? providerConfig.billing ?? role.billing) as BillingMode;
    if (!VALID_BILLING_MODES.has(billing)) {
      errors.push(`role ${roleId}: invalid billing ${String(billing)}`);
      continue;
    }
    let usdCap: number | undefined;
    if (billing === 'api-capped') {
      usdCap = override?.usd_cap ?? role.usd_cap;
      if (typeof usdCap !== 'number' || !Number.isFinite(usdCap) || usdCap <= 0) {
        errors.push(`role ${roleId}: api-capped roles require a positive finite usd_cap`);
      }
    } else {
      if (override?.usd_cap !== undefined) errors.push(`role ${roleId}: usd_cap is only allowed for api-capped roles`);
      usdCap = undefined;
    }
    const options = override?.options !== undefined ? structuredClone(override.options) : role.options;
    const timeoutSeconds = override?.timeout_seconds ?? role.timeout_seconds;
    let fallback: FallbackSpec | undefined;
    if (override?.fallback) {
      const fb = override.fallback;
      const fbProvider = resolveProvider(fb.provider, `role ${roleId} fallback`);
      if (fbProvider) {
        const fbFamily =
          fb.model_family ??
          (fbProvider.driver === 'anthropic' || fbProvider.driver === 'openai' || fbProvider.driver === 'gemini'
            ? fbProvider.driver
            : undefined);
        fallback = {
          provider: fb.provider,
          model: fb.model,
          ...(fbFamily === undefined ? {} : { model_family: fbFamily }),
          ...(fb.options === undefined ? {} : { options: structuredClone(fb.options) }),
        };
        checkNativeFallback(roleId, billing, fbProvider, fb.model);
      }
    } else if (role.fallback) {
      const fbProvider = resolveProvider(role.fallback.provider, `role ${roleId} fallback`);
      // A roles.yaml fallback gets the same driver-based family inference as a
      // profile fallback, so a profile alias for a native driver is checked.
      const fbFamily =
        role.fallback.model_family ??
        (fbProvider && (fbProvider.driver === 'anthropic' || fbProvider.driver === 'openai' || fbProvider.driver === 'gemini')
          ? fbProvider.driver
          : undefined);
      fallback = { ...role.fallback, ...(fbFamily === undefined ? {} : { model_family: fbFamily }) };
      if (fbProvider) checkNativeFallback(roleId, billing, fbProvider, role.fallback.model);
    }
    const driver = providerConfig.driver;
    if (driver !== 'opencode' && driver !== 'fake') {
      // A native driver calls a metered API. Only api-capped (USD cap and
      // price table) or self-hosted (private base_url, USD 0) can bound that
      // spend; a subscription role is never counted against any USD cap.
      if (billing === 'subscription') {
        errors.push(
          `role ${roleId}: native provider "${providerAlias}" (${driver}) cannot use subscription billing; use api-capped with usd_cap and a price, or self-hosted with a private base_url`,
        );
      }
      if (billing === 'api-capped' && !priceForModel(prices, model)) {
        errors.push(
          `role ${roleId}: api-capped role on native provider "${providerAlias}" requires a price table entry for model "${model}"`,
        );
      }
      if (billing === 'self-hosted' && !isPrivateOrLoopbackBaseUrl(providerConfig.base_url)) {
        errors.push(
          `role ${roleId}: self-hosted role requires a loopback or RFC1918 private base_url on provider "${providerAlias}"`,
        );
      }
    } else if (billing === 'self-hosted') {
      errors.push(`role ${roleId}: self-hosted billing requires a native provider with a private base_url`);
    }
    roles[roleId] = {
      ...role,
      provider: providerAlias,
      model,
      model_family: family,
      billing,
      usd_cap: usdCap,
      options,
      fallback,
      timeout_seconds: timeoutSeconds,
    };
  }

  // Resolve every declared profile provider even when no role references it.
  for (const alias of Object.keys(profileProviders)) resolveProvider(alias, `models.providers.${alias}`);

  const violations = auditorFamilyViolations(roles);
  const policy = activeProfile?.models?.policy;
  let auditorWaiver: string | undefined;
  if (policy?.auditor_family === 'waived' && typeof policy.waiver_reason === 'string' && policy.waiver_reason.trim().length >= 10) {
    auditorWaiver = policy.waiver_reason;
  }
  if (violations.length > 0 && auditorWaiver === undefined) {
    errors.push(...violations);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    manifest: { ...baseManifest, roles },
    providers: Object.fromEntries(resolvedProviders.entries()),
    prices,
    ...(auditorWaiver === undefined ? {} : { auditorWaiver }),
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

function lexicalWorkspaceTarget(workspaceDir: string, relative: string): string | null {
  const root = fs.realpathSync(workspaceDir);
  const lexical = path.resolve(root, relative);
  return pathInside(root, lexical) ? lexical : null;
}

function safeWorkspaceTarget(workspaceDir: string, relative: string): string | null {
  const root = fs.realpathSync(workspaceDir);
  const lexical = lexicalWorkspaceTarget(workspaceDir, relative);
  if (lexical === null) return null;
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

/**
 * The absolute paths of a scope. A file to write (`isWrite`) keeps the name it was given:
 * if a link stands there, resolving it would grant the file behind it, which may belong to
 * somebody else. With its own name `assertNoWorkspaceSymlinkEscape` refuses the job.
 */
function expandWorkspaceTargets(
  workspaceDir: string,
  values: string[],
  isWrite = false,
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
    const target = isWrite && !isDirectory ? lexicalWorkspaceTarget(workspaceDir, relative) : safeWorkspaceTarget(workspaceDir, relative);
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

/** Files of the Stage 7 shards. Only the shard jobs and the orchestrator use them: nobody reads or cites them after the merge. */
export const TRIAGE_SHARDS_DIR = 'work/triage-shards/';

/**
 * The manifest grants the folder of the shards only as the limit of what a shard role may
 * name. A shard names its own files in it, and no job ever gets the folder as a whole.
 */
const jobPaths = (granted: string[]): string[] => granted.filter((entry) => entry !== TRIAGE_SHARDS_DIR);

export function resolveShardReadScope(
  workspaceDir: string,
  role: RoleSpec,
  ctx: { area?: string; date?: string; scope?: 'area' | 'triage' } = {},
): ShardReadScope {
  const reads = jobPaths(resolveRoleReads(role, ctx));
  const regularReads = reads.filter((read) => read !== 'e2e/web/<specs-from-area-mapping>');
  const expanded = expandWorkspaceTargets(workspaceDir, regularReads);
  const ownWrites = expandWorkspaceTargets(workspaceDir, jobPaths(resolveRoleWrites(role, ctx)), true);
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
  const expanded = expandWorkspaceTargets(workspaceDir, jobPaths(resolveRoleWrites(role, ctx)), true);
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
  for (const w of jobPaths(resolveRoleWrites(role, { area }))) {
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
  for (const read of jobPaths(resolveRoleReads(role, { area }))) {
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
  for (const write of jobPaths(resolveRoleWrites(role, { area }))) {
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
    for (const specifier of extractRelativeModuleSpecifiersAst(text, current)) {
      for (const candidate of relativeImportCandidates(current, specifier)) {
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
