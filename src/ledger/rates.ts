import { AxalError, compileSchema, digestOf, isUtc, type Sha256Digest } from '#shared';

/** Everything the ledger can price. The category decides where a cost appears in a report. */
export const METERS = {
  input_tokens: 'model',
  cached_input_tokens: 'model',
  cache_write_tokens: 'model',
  output_tokens: 'model',
  hardware_ms: 'hardware',
  energy_mwh: 'energy',
  sandbox_ms: 'execution',
  index_bytes: 'indexing',
  review_ms: 'review',
  cloud_units: 'cloud',
} as const;
export type Meter = keyof typeof METERS;
export type CostCategory = (typeof METERS)[Meter];
export const METER_NAMES = Object.keys(METERS) as Meter[];
export const COST_CATEGORIES = [...new Set(Object.values(METERS))] as CostCategory[];

/** `null` means the meter ran and nobody knows the reading. It is never read as zero. */
export type Usage = Partial<Record<Meter, number | null>>;
/** An upper bound: every value is known. */
export type Ceiling = Partial<Record<Meter, number>>;

/** `micros` buys `per` units. Two integers, so $0.10 per million tokens is exact. */
export type Rate = { micros: number; per: number };
export type RateCard = {
  id: string;
  version: number;
  currency: string;
  /** A price is used from validFrom until validUntil. There is no open-ended price. */
  validFrom: string;
  validUntil: string;
  /** Prompts above this size use another price, so this card refuses them. Null: no such limit. */
  maxInputTokens: number | null;
  source: string;
  evidenceDigest: string;
  rates: Partial<Record<Meter, Rate>>;
};

const D = 'https://axal.vc/model/contracts/v1/common.schema.json#/$defs';
const integer = (minimum: number) => ({ type: 'integer', minimum, maximum: Number.MAX_SAFE_INTEGER });
const issues = compileSchema({
  type: 'object', additionalProperties: false,
  required: ['id', 'version', 'currency', 'validFrom', 'validUntil', 'maxInputTokens', 'source', 'evidenceDigest', 'rates'],
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9.-]{1,79}$' }, version: integer(1), currency: { $ref: `${D}/Currency` },
    validFrom: { $ref: `${D}/Timestamp` }, validUntil: { $ref: `${D}/Timestamp` },
    maxInputTokens: { anyOf: [integer(1), { type: 'null' }] },
    source: { type: 'string', minLength: 1, maxLength: 500 }, evidenceDigest: { $ref: `${D}/Digest` },
    rates: { type: 'object', minProperties: 1, additionalProperties: false, properties: Object.fromEntries(METER_NAMES.map((m) => [m, { type: 'object', additionalProperties: false, required: ['micros', 'per'], properties: { micros: integer(0), per: integer(1) } }])) },
  },
});

export function assertRateCard(value: unknown): RateCard {
  const found = issues(value);
  if (found.length) throw new AxalError('RATE_CARD_INVALID', `rate card: ${found[0]!.path} ${found[0]!.message}`, { issues: found });
  const card = value as RateCard;
  if (!isUtc(card.validFrom) || !isUtc(card.validUntil) || card.validUntil <= card.validFrom) throw new AxalError('RATE_CARD_INVALID', 'rate card: validUntil must be after validFrom');
  return card;
}
export const rateCardDigest = (card: RateCard): Sha256Digest => digestOf(card);

export function assertQuantity(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new AxalError('QUANTITY_INVALID', `${what} must be a non-negative integer`);
  return value as number;
}
const toNumber = (value: bigint): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new AxalError('QUANTITY_INVALID', 'the amount is too large');
  return Number(value);
};
/** Rounds up to a whole micro-unit, so a small charge never disappears. */
export function priceMicros(quantity: number, rate: Rate): number {
  const q = BigInt(assertQuantity(quantity, 'quantity')) * BigInt(assertQuantity(rate.micros, 'rate'));
  const per = BigInt(rate.per);
  return toNumber((q + per - 1n) / per);
}
export const sum = (values: Iterable<number>): number => {
  let total = 0n;
  for (const v of values) total += BigInt(v);
  return toNumber(total);
};

export type Priced = { ok: true; micros: number; byMeter: Partial<Record<Meter, number>> } | { ok: false; code: 'USAGE_UNKNOWN' | 'RATE_MISSING' | 'RATE_OUT_OF_RANGE'; meter: Meter };

/** Prices every meter or none. A missing reading or a missing rate is a refusal, not a zero. */
export function priceUsage(card: RateCard, usage: Usage): Priced {
  const byMeter: Partial<Record<Meter, number>> = {};
  for (const meter of METER_NAMES) {
    const quantity = usage[meter];
    if (quantity === undefined) continue;
    if (quantity === null) return { ok: false, code: 'USAGE_UNKNOWN', meter };
    const rate = card.rates[meter];
    if (!rate) return { ok: false, code: 'RATE_MISSING', meter };
    byMeter[meter] = priceMicros(quantity, rate);
  }
  const prompt = inputTokens(usage);
  if (card.maxInputTokens !== null && prompt !== null && prompt > card.maxInputTokens) return { ok: false, code: 'RATE_OUT_OF_RANGE', meter: 'input_tokens' };
  return { ok: true, micros: sum(Object.values(byMeter)), byMeter };
}
/** The three input meters are disjoint. A provider that reports cached tokens inside its input count must be split first. */
export function inputTokens(usage: Usage): number | null {
  const parts = [usage.input_tokens, usage.cached_input_tokens, usage.cache_write_tokens];
  return parts.includes(null) ? null : sum(parts.map((p) => p ?? 0));
}

/** Straight-line cost of one machine. Utilization is an input because it dominates the result. */
export type HardwareCost = { purchaseMicros: number; residualMicros: number; months: number; productiveHoursPerMonth: number };
export function hardwareRate(h: HardwareCost): Rate {
  for (const [k, v] of Object.entries(h)) assertQuantity(v, k);
  if (h.months < 1 || h.productiveHoursPerMonth < 1 || h.productiveHoursPerMonth > 744 || h.residualMicros > h.purchaseMicros) throw new AxalError('RATE_CARD_INVALID', 'impossible amortization inputs');
  return { micros: h.purchaseMicros - h.residualMicros, per: h.months * h.productiveHoursPerMonth * 3_600_000 };
}
export const energyRate = (microsPerKwh: number): Rate => ({ micros: assertQuantity(microsPerKwh, 'energy price'), per: 1_000_000 });
export const reviewRate = (microsPerHour: number): Rate => ({ micros: assertQuantity(microsPerHour, 'hourly rate'), per: 3_600_000 });
