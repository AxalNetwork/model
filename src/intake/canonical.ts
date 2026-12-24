import { AxalError } from '#shared';

export { canonicalize as canonicalJson, deriveId, digestOf, sha256 } from '#shared';

/** Something was refused. Messages are fixed text and never quote a source, so they are safe to log. */
export class IntakeError extends AxalError {
  constructor(message: string) { super('INTAKE_REFUSED', message); this.name = 'IntakeError'; }
}

const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** Milliseconds for a strict UTC timestamp; throws on anything else, including impossible dates. */
export function utcMs(value: string): number {
  const ms = UTC.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) throw new IntakeError('not a UTC timestamp');
  return ms;
}

/** Code-unit order: the same on every machine, unlike localeCompare. */
export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
