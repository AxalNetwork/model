/**
 * The part of the shared contracts that a portable package may use: errors, time, canonical JSON,
 * schema compilation and the scan for secrets. `src/shared` stays the only source of the code; the
 * pack script puts it into a package of its own. Nothing here knows a project, a policy or a database.
 */
export const CONTRACTS_VERSION = '1.0.0';
export { AxalError, type Issue } from '../../src/shared/errors.ts';
export { isUtc, ManualClock, nowUtc, parseUtc, systemClock, toUtc, type Clock } from '../../src/shared/clock.ts';
export { canonicalize, deriveId, digestOf, sha256, type Sha256Digest } from '../../src/shared/canonical.ts';
export { compileSchema } from '../../src/shared/contracts/schema.ts';
export { scanValue } from '../../src/shared/public-data.ts';
