// Bounds of the audit rework, in a file without imports so the target profile can check them too.
export const MAX_AUDIT_REWORK_ROUNDS = 2;
export const DEFAULT_AUDIT_REWORK_ROUNDS = 1;
export const DEFAULT_CLEAN_REPEATS = 3;
/** Each repeat runs every changed case once more against the application. */
export const MAX_CLEAN_REPEATS = 10;

/** Problems of the two limits, shared by the target profile and the engine option. */
export function auditReworkLimitProblems(maxRounds: unknown, cleanRepeats: unknown): Array<{ field: 'maxRounds' | 'cleanRepeats'; message: string }> {
  const problems: Array<{ field: 'maxRounds' | 'cleanRepeats'; message: string }> = [];
  if (maxRounds !== undefined && (!Number.isInteger(maxRounds) || (maxRounds as number) < 0 || (maxRounds as number) > MAX_AUDIT_REWORK_ROUNDS)) {
    problems.push({ field: 'maxRounds', message: `must be an integer from 0 to ${MAX_AUDIT_REWORK_ROUNDS}` });
  }
  if (cleanRepeats !== undefined && (!Number.isInteger(cleanRepeats) || (cleanRepeats as number) < 1 || (cleanRepeats as number) > MAX_CLEAN_REPEATS)) {
    problems.push({ field: 'cleanRepeats', message: `must be an integer from 1 to ${MAX_CLEAN_REPEATS}` });
  }
  return problems;
}
