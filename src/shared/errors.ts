/** Stable error codes owned by the foundation. Modules add their own codes next to their code. */
export const FOUNDATION_CODES = [
  'INVALID_JSON',
  'RECORD_TOO_LARGE',
  'NOT_CANONICAL',
  'UNKNOWN_KIND',
  'UNSUPPORTED_SCHEMA_VERSION',
  'SCHEMA_INVALID',
  'SEMANTIC_INVALID',
  'PROJECT_MISMATCH',
  'DIGEST_MISMATCH',
  'SECRET_DETECTED',
  'PRIVATE_REFERENCE',
  'DIGEST_CONFLICT',
  'NOT_FOUND',
  'MIGRATION_DRIFT',
  'STORAGE_CORRUPT',
  'NETWORK_DISABLED',
  'ADAPTER_UNAVAILABLE',
  'ADAPTER_PROTOCOL',
  'CANCELLED',
  'TIMEOUT',
] as const;
export type FoundationCode = (typeof FOUNDATION_CODES)[number];

/** One failure. `path` is a JSON Pointer into the record, or empty. Never put a secret value in a message. */
export type Issue<C extends string = string> = { code: C; message: string; path: string };

export class AxalError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly issues: readonly Issue[];
  constructor(code: string, message: string, options: { retryable?: boolean; issues?: readonly Issue[]; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AxalError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.issues = options.issues ?? [];
  }
}
