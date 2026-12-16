// Test data kinds and per-project reset planning
// (docs/real-world-adoption.md section 1 "Test data", section 2, section 3).
//
// Cases carry optional data_kind and needs_clean_state fields. A project-level
// inputs/test-data.json assigns or overrides them after the cases are written,
// without editing agent-written work/cases/*.json. Reset planning is pure: the
// result hash is part of the Stage 6 execution checkpoint.
import crypto from 'node:crypto';
import { readOptionalRegularFileBytes } from './safe-fs.ts';
import {
  TEST_DATA_KINDS,
  type TestCase,
  type TestDataKind,
} from '../schemas.ts';

export const RESET_POLICIES = ['per-spec', 'flow-aware'] as const;
export type ResetPolicy = (typeof RESET_POLICIES)[number];

const RESET_POLICY_SET = new Set<string>(RESET_POLICIES);
const TEST_DATA_KIND_SET = new Set<string>(TEST_DATA_KINDS);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CASE_ID_RE = /^[a-z][a-z0-9-]*-\d{3}$/;

export const TEST_DATA_CONFIG_PATH = 'inputs/test-data.json';
export const MAX_TEST_DATA_CONFIG_BYTES = 256 * 1024;

export type TestDataCaseOverride = {
  data_kind?: TestDataKind;
  needs_clean_state?: boolean;
};

export type TestDataConfig = {
  version: 1;
  reset_policy?: ResetPolicy;
  cases?: Record<string, TestDataCaseOverride>;
};

export type TestDataSpecInput = {
  caseId: string;
  flow?: string;
  dataKind?: TestDataKind;
  needsCleanState?: boolean;
};

export type SpecResetDecision = {
  caseId: string;
  flow: string | null;
  dataKind: TestDataKind | null;
  needsCleanState: boolean;
  resetBefore: boolean;
  reason: string;
};

export type WorkspaceTestDataPlan = {
  resetPolicy: ResetPolicy;
  /** True when inputs/test-data.json was present (even if empty of overrides). */
  configPresent: boolean;
  /** SHA-256 of the raw inputs/test-data.json bytes, or "none" when absent. */
  configHash: string;
  decisions: SpecResetDecision[];
  resets: number;
  sharedStateSpecs: number;
  resetPlanHash: string;
  /** inputs/test-data.json case ids that match no case (a typo never applies silently). */
  unknownConfigCaseIds: string[];
};

function describeValue(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  try {
    return String(raw);
  } catch {
    return Object.prototype.toString.call(raw);
  }
}

export function validateResetPolicy(raw: unknown): ResetPolicy {
  if (raw === undefined) return 'per-spec';
  if (typeof raw !== 'string' || !RESET_POLICY_SET.has(raw)) {
    throw new Error(`invalid reset policy "${describeValue(raw)}" (allowed: ${RESET_POLICIES.join(', ')})`);
  }
  return raw as ResetPolicy;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function failConfig(message: string): never {
  throw new Error(`invalid test data config ${TEST_DATA_CONFIG_PATH}: ${message}`);
}

function assertNoPrototypeKeys(record: Record<string, unknown>, label: string): void {
  for (const key of Object.keys(record)) {
    if (PROTOTYPE_KEYS.has(key)) failConfig(`${label} contains a forbidden prototype key "${key}"`);
  }
}

function validateTestDataConfigValue(parsed: unknown): TestDataConfig {
  if (!isPlainObject(parsed)) failConfig('root must be a JSON object');
  assertNoPrototypeKeys(parsed, 'root');
  for (const key of Object.keys(parsed)) {
    if (!['version', 'reset_policy', 'cases'].includes(key)) failConfig(`unknown field "${key}"`);
  }
  if (parsed.version !== 1) failConfig('version must be 1');

  const normalized: TestDataConfig = { version: 1 };
  if (Object.prototype.hasOwnProperty.call(parsed, 'reset_policy')) {
    if (parsed.reset_policy !== undefined) {
      try {
        normalized.reset_policy = validateResetPolicy(parsed.reset_policy);
      } catch (error) {
        failConfig(`reset_policy ${(error as Error).message}`);
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'cases')) {
    if (!isPlainObject(parsed.cases)) failConfig('cases must be an object');
    assertNoPrototypeKeys(parsed.cases, 'cases');
    const cases: Record<string, TestDataCaseOverride> = {};
    for (const [caseId, rawOverride] of Object.entries(parsed.cases)) {
      if (!CASE_ID_RE.test(caseId)) failConfig(`cases has an invalid case id "${caseId}"`);
      if (!isPlainObject(rawOverride)) failConfig(`cases.${caseId} must be an object`);
      assertNoPrototypeKeys(rawOverride, `cases.${caseId}`);
      for (const key of Object.keys(rawOverride)) {
        if (!['data_kind', 'needs_clean_state'].includes(key)) {
          failConfig(`cases.${caseId} has unknown field "${key}"`);
        }
      }
      const override: TestDataCaseOverride = {};
      if (Object.prototype.hasOwnProperty.call(rawOverride, 'data_kind') && rawOverride.data_kind !== undefined) {
        if (typeof rawOverride.data_kind !== 'string' || !TEST_DATA_KIND_SET.has(rawOverride.data_kind)) {
          failConfig(`cases.${caseId}.data_kind invalid (allowed: ${TEST_DATA_KINDS.join(', ')})`);
        }
        override.data_kind = rawOverride.data_kind as TestDataKind;
      }
      if (Object.prototype.hasOwnProperty.call(rawOverride, 'needs_clean_state') && rawOverride.needs_clean_state !== undefined) {
        if (typeof rawOverride.needs_clean_state !== 'boolean') {
          failConfig(`cases.${caseId}.needs_clean_state must be boolean`);
        }
        override.needs_clean_state = rawOverride.needs_clean_state;
      }
      cases[caseId] = override;
    }
    normalized.cases = cases;
  }
  return normalized;
}

function readWorkspaceTestDataConfigWithBytes(
  workspaceDir: string,
): { config: TestDataConfig; bytes: Buffer } | null {
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(workspaceDir, TEST_DATA_CONFIG_PATH, {
      maxBytes: MAX_TEST_DATA_CONFIG_BYTES,
    });
  } catch (error) {
    throw new Error(`invalid test data config ${(error as Error).message}`);
  }
  if (bytes === null) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new Error(
      `invalid test data config ${TEST_DATA_CONFIG_PATH}: not valid UTF-8 JSON (${(error as Error).message})`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `invalid test data config ${TEST_DATA_CONFIG_PATH}: not valid UTF-8 JSON (${(error as Error).message})`,
    );
  }
  return { config: validateTestDataConfigValue(parsed), bytes };
}

export function readWorkspaceTestDataConfig(workspaceDir: string): TestDataConfig | null {
  return readWorkspaceTestDataConfigWithBytes(workspaceDir)?.config ?? null;
}

/** Startup fail-fast validation for runPipeline; throws on any broken config. */
export function validateWorkspaceTestDataConfig(workspaceDir: string): TestDataConfig | null {
  return readWorkspaceTestDataConfig(workspaceDir);
}

export function planSpecResets(
  orderedSpecs: TestDataSpecInput[],
  policy: ResetPolicy,
): SpecResetDecision[] {
  if (!Array.isArray(orderedSpecs)) throw new Error('orderedSpecs must be an array');
  const effectivePolicy = validateResetPolicy(policy);
  for (const [index, spec] of orderedSpecs.entries()) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`orderedSpecs[${index}] must be an object`);
    }
    if (typeof spec.caseId !== 'string' || spec.caseId.length === 0) {
      throw new Error(`orderedSpecs[${index}].caseId must be a non-empty string`);
    }
    if (spec.flow !== undefined && typeof spec.flow !== 'string') {
      throw new Error(`orderedSpecs[${index}].flow must be a string`);
    }
    if (spec.dataKind !== undefined && (typeof spec.dataKind !== 'string' || !TEST_DATA_KIND_SET.has(spec.dataKind))) {
      throw new Error(`orderedSpecs[${index}].dataKind is invalid`);
    }
    if (spec.needsCleanState !== undefined && typeof spec.needsCleanState !== 'boolean') {
      throw new Error(`orderedSpecs[${index}].needsCleanState must be boolean`);
    }
  }

  if (effectivePolicy === 'per-spec') {
    return orderedSpecs.map((spec) => ({
      caseId: spec.caseId,
      flow: spec.flow ?? null,
      dataKind: spec.dataKind ?? null,
      needsCleanState: spec.needsCleanState === true,
      resetBefore: true,
      reason: 'per-spec',
    }));
  }

  const decisions: SpecResetDecision[] = [];
  let dirtySinceReset = false;
  let prevDirtyReason: 'prior-created-and-kept' | 'prior-unclassified-case' = 'prior-unclassified-case';
  let prevFlow: string | null = null;
  for (const [index, spec] of orderedSpecs.entries()) {
    let resetBefore: boolean;
    let reason: string;
    if (index === 0) {
      resetBefore = true;
      reason = 'batch-start';
      dirtySinceReset = false;
    } else if (spec.needsCleanState === true) {
      resetBefore = true;
      reason = 'needs-clean-state';
      dirtySinceReset = false;
    } else if (spec.flow !== undefined && spec.flow === prevFlow) {
      resetBefore = false;
      reason = 'shared-flow-state';
    } else if (dirtySinceReset) {
      resetBefore = true;
      reason = prevDirtyReason;
      dirtySinceReset = false;
    } else if (spec.dataKind === undefined) {
      resetBefore = true;
      reason = 'unclassified-case';
      dirtySinceReset = false;
    } else {
      resetBefore = false;
      reason = 'clean-state-reused';
    }
    decisions.push({
      caseId: spec.caseId,
      flow: spec.flow ?? null,
      dataKind: spec.dataKind ?? null,
      needsCleanState: spec.needsCleanState === true,
      resetBefore,
      reason,
    });
    if (spec.dataKind === 'created-and-kept') {
      dirtySinceReset = true;
      prevDirtyReason = 'prior-created-and-kept';
    } else if (spec.dataKind === undefined) {
      dirtySinceReset = true;
      prevDirtyReason = 'prior-unclassified-case';
    }
    prevFlow = spec.flow ?? null;
  }
  return decisions;
}

function canonicalize(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalize(record[key]);
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function hashResetPlan(
  resetPolicy: ResetPolicy,
  configHash: string,
  decisions: SpecResetDecision[],
): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson({ resetPolicy, config: configHash, decisions }))
    .digest('hex');
}

export function resolveWorkspaceTestDataPlan(
  workspaceDir: string,
  orderedCaseIds: string[],
  allCases: TestCase[],
  opts: { resetPolicy?: ResetPolicy } = {},
): WorkspaceTestDataPlan {
  const loaded = readWorkspaceTestDataConfigWithBytes(workspaceDir);
  const config = loaded?.config ?? null;
  const explicitPolicy = opts.resetPolicy === undefined ? undefined : validateResetPolicy(opts.resetPolicy);
  const resetPolicy = explicitPolicy ?? config?.reset_policy ?? 'per-spec';
  const configHash = loaded ? crypto.createHash('sha256').update(loaded.bytes).digest('hex') : 'none';

  const casesById = new Map<string, TestCase>();
  for (const c of allCases) casesById.set(c.id, c);
  const overrides = new Map<string, TestDataCaseOverride>();
  if (config?.cases) {
    for (const [caseId, override] of Object.entries(config.cases)) overrides.set(caseId, override);
  }

  const specs: TestDataSpecInput[] = orderedCaseIds.map((caseId) => {
    const c = casesById.get(caseId);
    const override = overrides.get(caseId);
    const dataKind = override?.data_kind ?? c?.data_kind;
    const needsCleanState = override?.needs_clean_state ?? c?.needs_clean_state;
    return {
      caseId,
      ...(c?.flow !== undefined ? { flow: c.flow } : {}),
      ...(dataKind !== undefined ? { dataKind } : {}),
      ...(needsCleanState !== undefined ? { needsCleanState } : {}),
    };
  });
  const decisions = planSpecResets(specs, resetPolicy);
  const resets = decisions.filter((d) => d.resetBefore).length;
  const sharedStateSpecs = decisions.filter((d) => !d.resetBefore).length;
  const resetPlanHash = hashResetPlan(resetPolicy, configHash, decisions);
  const unknownConfigCaseIds = [...overrides.keys()].filter((caseId) => !casesById.has(caseId)).sort();
  return {
    resetPolicy,
    configPresent: loaded !== null,
    configHash,
    decisions,
    resets,
    sharedStateSpecs,
    resetPlanHash,
    unknownConfigCaseIds,
  };
}
