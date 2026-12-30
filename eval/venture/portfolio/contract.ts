import { compileSchema } from '#shared';

export const version = 'synthetic-portfolio-v1';
export const policy = { version: 'portfolio-dev-v1', reportGraceDays: 7, baselineMonths: 3, seasonMonths: 12, residualMonths: 6 } as const;
export const metrics = ['revenue', 'retention'] as const;
export type Metric = typeof metrics[number];
export type Request = { tenantId: string; portfolioId: string; period: string; asOf: string };
export type Holding = { tenantId: string; portfolioId: string; id: string; access: 'allowed' | 'denied'; startsOn: string;
  endsOn: string | null; currency: string; metrics: Metric[]; sourceIds: string[] };
export type Source = { id: string; revision: string };
export type Reading = { kind: 'amount'; minorUnits: number; currency: string }
  | { kind: 'ratio'; numerator: number; denominator: number }
  | { kind: 'unreadable' | 'stale' | 'withdrawn' };
export type Observation = { tenantId: string; portfolioId: string; holdingId: string; metric: Metric; period: string; id: string;
  replaces: string | null; knownOn: string; source: Source; reading: Reading };
export type Resolution = { tenantId: string; portfolioId: string; holdingId: string; period: string; knownOn: string; source: Source; metrics: Metric[] };
export type Snapshot = { status: 'served'; contract: typeof version; request: Request; epoch: string;
  holdings: Holding[]; readings: Observation[]; resolutions: Resolution[] }
  | { status: 'denied' | 'absent' | 'unknown' | 'error' };
export interface PortfolioPort {
  read(request: Readonly<Request>): Promise<Snapshot>;
  /** Confirm the entire read epoch, including sharing, recordings and source withdrawal. */
  confirm(request: Readonly<Request>, epoch: string): Promise<boolean>;
}

const str = (pattern: string, maxLength: number) => ({ type: 'string', pattern, maxLength });
const id = str('^[A-Za-z0-9][A-Za-z0-9._-]*$', 64);
const month = str('^20[0-9]{2}-(0[1-9]|1[0-2])$', 7);
const day = str('^20[0-9]{2}-(0[1-9]|1[0-2])-[0-9]{2}$', 10);
const currency = str('^[A-Z]{3}$', 3);
const enumeration = (...values: string[]) => ({ enum: values });
const list = (items: object, maxItems: number, uniqueItems = false) => ({ type: 'array', items, maxItems, uniqueItems });
const record = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const scope = { tenantId: id, portfolioId: id };
const request = record({ ...scope, period: month, asOf: day });
const source = record({ id, revision: id });
const metric = enumeration(...metrics);
const reading = { oneOf: [record({ kind: enumeration('amount'), minorUnits: count, currency }),
  record({ kind: enumeration('ratio'), numerator: count, denominator: count }), record({ kind: enumeration('unreadable', 'stale', 'withdrawn') })] };

export const requestIssues = compileSchema(request);
export const snapshotIssues = compileSchema({ oneOf: [record({ status: enumeration('served'), contract: enumeration(version), request, epoch: id,
  holdings: list({ type: 'object' }, 100), readings: list({ type: 'object' }, 12_000), resolutions: list({ type: 'object' }, 1000) }),
  record({ status: enumeration('denied', 'absent', 'unknown', 'error') })] });
export const holdingIssues = compileSchema(record({ ...scope, id, access: enumeration('allowed', 'denied'), startsOn: day, endsOn: nullable(day),
  currency, metrics: list(metric, metrics.length, true), sourceIds: list(id, 32, true) }));
export const readingIssues = compileSchema(record({ ...scope, holdingId: id, metric, period: month, id, replaces: nullable(id), knownOn: day, source, reading }));
export const resolutionIssues = compileSchema(record({ ...scope, holdingId: id, period: month, knownOn: day, source, metrics: { ...list(metric, metrics.length, true), minItems: 1 } }));
export const draftIssues = compileSchema(record({ policyVersion: enumeration(policy.version), holdingId: id, period: month,
  detector: enumeration('threshold', 'historical', 'seasonal'), status: enumeration('needs-human-review'),
  signals: list(record({ metric, kind: enumeration('deviation', 'data-quality'), reason: str('^[a-z-]+$', 64),
    evidence: list(record({ period: month, knownOn: day, source }), 640) }), metrics.length, true),
  hypotheses: list(enumeration('reporting-delay', 'changed-definition', 'seasonality', 'operating-change'), 4, true),
  evidenceNeeded: list(enumeration('confirm-report', 'reconcile-sources', 'verify-units', 'review-operating-context'), 4, true) }));

export function isDay(value: string): boolean {
  const time = Date.parse(value);
  return value.length === 10 && Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
export function shiftMonth(period: string, offset: number): string {
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1 + offset, 1)).toISOString().slice(0, 7);
}
export function deadline(period: string): string {
  const start = Date.parse(`${shiftMonth(period, 1)}-01`);
  return new Date(start + policy.reportGraceDays * 86_400_000).toISOString().slice(0, 10);
}
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
