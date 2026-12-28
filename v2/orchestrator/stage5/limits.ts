// Bounds of Stage 5 in packets (docs/adr/stage5-packet-decomposition.md, Track B), in a
// file without imports so the target profile can check them too.

export const AUTOMATION_MODES = ['area', 'packets'] as const;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];

/** The optional `automation` section of a target profile. Only the fields somebody wrote are kept. */
export type TargetProfileAutomation = {
  /** Left out, Stage 5 works per area as it always did. It never follows `test_design.enforce`. */
  mode?: AutomationMode;
  /** 1 to 20, default 5. A web packet never holds more than 3 (`MAX_WEB_CASES_PER_PACKET`). */
  max_cases_per_packet?: number;
  /** The context window of the authoring model, at least 16,000. The first turn of a packet is planned from it. */
  context_window_tokens?: number;
  /** 1 to 5, default 2. */
  max_packet_attempts?: number;
  /** 0 to 3, default 2. A failure that moves to a later step earns one more round. */
  max_draft_fix_rounds?: number;
  /** Turns of an area over all its packets and draft fixes, at least 1, default 300: many small calls must not add up unnoticed. */
  area_turn_cap?: number;
};

export type AutomationConfig = {
  mode: AutomationMode;
  maxCasesPerPacket: number;
  contextWindowTokens: number;
  maxPacketAttempts: number;
  maxDraftFixRounds: number;
  areaTurnCap: number;
};

export const MAX_CASES_PER_PACKET = 20;
export const MIN_CONTEXT_WINDOW_TOKENS = 16_000;
export const MAX_PACKET_ATTEMPTS = 5;
export const MAX_DRAFT_FIX_ROUNDS = 3;

export const AUTOMATION_DEFAULTS: Readonly<AutomationConfig> = Object.freeze({
  mode: 'area',
  maxCasesPerPacket: 5,
  // Holds for most current models. A profile for a smaller one has to say so.
  contextWindowTokens: 128_000,
  maxPacketAttempts: 2,
  maxDraftFixRounds: 2,
  areaTurnCap: 300,
});

const INTEGER_FIELDS: ReadonlyArray<{ field: Exclude<keyof TargetProfileAutomation, 'mode'>; min: number; max?: number }> = [
  { field: 'max_cases_per_packet', min: 1, max: MAX_CASES_PER_PACKET },
  { field: 'context_window_tokens', min: MIN_CONTEXT_WINDOW_TOKENS },
  { field: 'max_packet_attempts', min: 1, max: MAX_PACKET_ATTEMPTS },
  { field: 'max_draft_fix_rounds', min: 0, max: MAX_DRAFT_FIX_ROUNDS },
  { field: 'area_turn_cap', min: 1 },
];
const AUTOMATION_KEYS: ReadonlySet<string> = new Set(['mode', ...INTEGER_FIELDS.map(({ field }) => field)]);

/**
 * Reads the section and says what is wrong with it. `field` is empty for a
 * problem of the section itself. A value is never rounded, clamped or guessed.
 */
export function parseAutomationSection(raw: unknown): { section: TargetProfileAutomation; problems: Array<{ field: string; message: string }> } {
  const section: TargetProfileAutomation = {};
  const problems: Array<{ field: string; message: string }> = [];
  const prototype: unknown = typeof raw === 'object' && raw !== null ? Object.getPrototypeOf(raw) : undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || (prototype !== Object.prototype && prototype !== null)) {
    return { section, problems: [{ field: '', message: 'must be an object' }] };
  }
  // Own keys only, `__proto__` included: a name that is none of ours is refused, whatever it is.
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || !AUTOMATION_KEYS.has(key)) problems.push({ field: '', message: `unknown field "${String(key).slice(0, 80)}"` });
  }
  const read = (key: string): unknown => (Object.hasOwn(raw, key) ? (raw as Record<string, unknown>)[key] : undefined);
  const mode = read('mode');
  if (mode !== undefined) {
    if ((AUTOMATION_MODES as readonly unknown[]).includes(mode)) section.mode = mode as AutomationMode;
    else problems.push({ field: 'mode', message: `must be one of ${AUTOMATION_MODES.join(', ')}` });
  }
  for (const { field, min, max } of INTEGER_FIELDS) {
    const value = read(field);
    if (value === undefined) continue;
    if (Number.isSafeInteger(value) && (value as number) >= min && (max === undefined || (value as number) <= max)) section[field] = value as number;
    else problems.push({ field, message: max === undefined ? `must be an integer of at least ${min}` : `must be an integer from ${min} to ${max}` });
  }
  return { section, problems };
}

/**
 * The effective settings. It takes the `automation` section and nothing else,
 * so no other part of a profile, `test_design.enforce` least of all, can turn
 * packets on.
 */
export function resolveAutomationConfig(profile?: { automation?: TargetProfileAutomation } | null): AutomationConfig {
  const { section, problems } = parseAutomationSection(profile?.automation ?? {});
  if (problems.length > 0) throw new Error(problems.map(({ field, message }) => `automation${field ? `.${field}` : ''} ${message}`).join('; '));
  return {
    mode: section.mode ?? AUTOMATION_DEFAULTS.mode,
    maxCasesPerPacket: section.max_cases_per_packet ?? AUTOMATION_DEFAULTS.maxCasesPerPacket,
    contextWindowTokens: section.context_window_tokens ?? AUTOMATION_DEFAULTS.contextWindowTokens,
    maxPacketAttempts: section.max_packet_attempts ?? AUTOMATION_DEFAULTS.maxPacketAttempts,
    maxDraftFixRounds: section.max_draft_fix_rounds ?? AUTOMATION_DEFAULTS.maxDraftFixRounds,
    areaTurnCap: section.area_turn_cap ?? AUTOMATION_DEFAULTS.areaTurnCap,
  };
}
