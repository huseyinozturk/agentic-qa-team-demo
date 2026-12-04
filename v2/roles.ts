// Loads and validates v2/roles.yaml (single source of truth) and generates
// per-role OpenCode permission configs deterministically so prompts and
// permissions never drift.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { SchemaName } from './schemas.ts';

export type ProviderId = 'opencode' | 'fake';
export type ModelFamily = string;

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
  options?: Record<string, unknown>;
  fallback?: FallbackSpec;
  timeout_seconds?: number;
  sharded: 'none' | 'area';
  conditional: boolean;
  wake_when: string;
  max_retries: number;
  tools: string[];
  bash_allow: string[];
  writes: string[];
  output_schema: SchemaName;
};

export type RolesManifest = {
  version: number;
  billing: 'subscription-only';
  defect_catalog_visible: boolean;
  opencode_timeout_seconds: number;
  roles: Record<string, RoleSpec>;
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROLES_FILE = path.join(HERE, 'roles.yaml');

const VALID_PROVIDERS = new Set<string>(['opencode', 'fake']);
const VALID_SCHEMAS = new Set<string>([
  'watch',
  'strategy',
  'area-cases',
  'testability',
  'automation-area',
  'triage',
  'audit',
  'decisions',
]);
const BASH_ALLOWED_ROLES = new Set<string>(['automation-api', 'automation-web']);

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
  if (m.billing !== 'subscription-only') errors.push('manifest.billing must be "subscription-only" (no API keys)');
  if (m.defect_catalog_visible !== false) errors.push('manifest.defect_catalog_visible must be false');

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
    if (!Array.isArray(r.bash_allow)) errors.push(`role ${id}: bash_allow must be an array`);
    if (!Array.isArray(r.writes) || r.writes.length === 0) errors.push(`role ${id}: writes must be non-empty`);
    if (typeof r.output_schema !== 'string' || !VALID_SCHEMAS.has(r.output_schema)) {
      errors.push(`role ${id}: invalid output_schema ${String(r.output_schema)}`);
    }

    const tools = Array.isArray(r.tools) ? (r.tools as string[]) : [];
    const bashAllow = Array.isArray(r.bash_allow) ? (r.bash_allow as string[]) : [];
    const hasBash = tools.includes('Bash');

    // Structural security invariant: only automation roles may hold Bash.
    if (hasBash && !BASH_ALLOWED_ROLES.has(id)) {
      errors.push(`role ${id}: Bash tool is forbidden for non-automation roles`);
    }
    if (!hasBash && bashAllow.length > 0) {
      errors.push(`role ${id}: bash_allow must be empty when Bash is not in tools`);
    }
    if (hasBash && bashAllow.length === 0) {
      errors.push(`role ${id}: Bash requires explicit bash_allow entries`);
    }

    roles[id] = {
      id,
      purpose: String(r.purpose ?? ''),
      provider: r.provider as ProviderId,
      model: String(r.model ?? ''),
      model_family: String(r.model_family ?? ''),
      options: (r.options as Record<string, unknown> | undefined) ?? undefined,
      fallback: r.fallback as FallbackSpec | undefined,
      timeout_seconds: typeof r.timeout_seconds === 'number' ? Math.floor(r.timeout_seconds) : undefined,
      sharded: r.sharded as 'none' | 'area',
      conditional: Boolean(r.conditional),
      wake_when: String(r.wake_when ?? ''),
      max_retries: Number(r.max_retries ?? 0),
      tools,
      bash_allow: bashAllow,
      writes: (r.writes as string[]) ?? [],
      output_schema: r.output_schema as SchemaName,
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
      billing: 'subscription-only',
      defect_catalog_visible: false,
      opencode_timeout_seconds: opencodeTimeoutSeconds,
      roles,
    },
  };
}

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
export function buildOpenCodePermissions(role: RoleSpec, area?: string): {
  permission: Record<string, unknown>;
} {
  const writeRules: Record<string, 'allow' | 'deny'> = { '*': 'deny' };
  for (const w of role.writes) {
    const resolved = area ? w.replaceAll('<area>', area) : w.replaceAll('<area>', '*');
    const pattern = resolved.endsWith('/') ? `${resolved}**` : resolved;
    writeRules[pattern] = 'allow';
  }

  let bashRule: 'deny' | Record<string, 'allow' | 'deny'> = 'deny';
  if (role.tools.includes('Bash')) {
    const rules: Record<string, 'allow' | 'deny'> = { '*': 'deny' };
    for (const cmd of role.bash_allow) {
      // Convert `cmd:*` suffix syntax into OpenCode's glob `cmd *`
      rules[cmd.endsWith(':*') ? `${cmd.slice(0, -2)} *` : cmd] = 'allow';
    }
    bashRule = rules;
  }

  const readRules: Record<string, 'allow' | 'deny'> = {
    '*': 'allow',
    '*.env': 'deny',
    '*.env.*': 'deny',
    'node_modules/**': 'deny',
  };

  return {
    permission: {
      '*': 'deny',
      external_directory: 'deny',
      read: readRules,
      list: 'allow',
      glob: 'allow',
      grep: 'allow',
      write: writeRules,
      edit: writeRules,
      bash: bashRule,
      skill: 'deny',
      webfetch: 'deny',
      websearch: 'deny',
      browser: 'deny',
      task: 'deny',
    },
  };
}
