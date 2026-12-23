// The one `infra_error` contract (#248 and #250): the run could not judge the
// application because something around it failed (target, bundle, server,
// broker, driver). An infrastructure failure is never a test result and never
// a killed bug.

export const INFRA_ERROR_CODES = [
  'preflight_failed',
  'bundle_mismatch',
  'bundle_unknown',
  'bundle_drift',
  'server_start',
  'server_crash',
  'broker',
  'driver',
  'run_timeout',
  'spec_refused',
] as const;

export type InfraErrorCode = (typeof INFRA_ERROR_CODES)[number];

export type InfraErrorRecord = {
  code: InfraErrorCode;
  message: string;
  stage?: string;
  bug_id?: string;
  case_id?: string;
  expected?: string;
  found?: string;
  details?: Record<string, unknown>;
};

export class InfraError extends Error {
  readonly record: InfraErrorRecord;
  readonly code: InfraErrorCode;

  constructor(record: InfraErrorRecord, options?: ErrorOptions) {
    super(record.message, options);
    this.name = 'InfraError';
    this.record = record;
    this.code = record.code;
  }
}

export function isInfraError(value: unknown): value is InfraError {
  return value instanceof InfraError;
}

/** Is this value (typically parsed from disk) a well-formed infra_error record? */
export function isInfraErrorRecord(value: unknown): value is InfraErrorRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { code, message } = value as { code?: unknown; message?: unknown };
  return (
    (INFRA_ERROR_CODES as readonly unknown[]).includes(code) &&
    typeof message === 'string' &&
    message.trim() !== ''
  );
}
