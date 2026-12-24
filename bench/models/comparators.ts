import { readFileSync } from 'node:fs';
import { AxalError, digestOf } from '#shared';
import { assertRateCard, type Meter, type RateCard } from '../../src/ledger/index.ts';

export type Comparator = {
  id: string; name: string; evidence: 'vendor_page' | 'secondary'; source: string; microsPerMTok: Partial<Record<Meter, number>>;
  contextTokens: number | null; maxOutputTokens: number | null; longContext: { aboveInputTokens: number; inputTimes: number; outputTimesTenths: number } | null; note: string;
};
export type Comparators = { schemaVersion: 'axal.comparators/1'; currency: string; collectedAt: string; note: string; models: Comparator[] };
export const loadComparators = (): Comparators => JSON.parse(readFileSync(new URL('./comparators.json', import.meta.url), 'utf8')) as Comparators;

/**
 * A price list for planning. It gives no access: the gateway has no hosted adapter. A price that was not
 * read from the vendor is refused, and a price list expires after 30 days because vendors change them.
 */
export function comparatorRateCard(c: Comparators, id: string): RateCard {
  const m = c.models.find((x) => x.id === id);
  if (!m) throw new AxalError('RATE_MISSING', `no comparator ${id}`);
  if (m.evidence !== 'vendor_page') throw new AxalError('RATE_MISSING', `the price of ${id} was not read from its vendor`);
  const validFrom = `${c.collectedAt}T00:00:00.000Z`;
  return assertRateCard({
    id: `hosted-${m.id}`, version: 1, currency: c.currency, validFrom, validUntil: new Date(Date.parse(validFrom) + 30 * 86_400_000).toISOString(), maxInputTokens: m.longContext?.aboveInputTokens ?? m.contextTokens,
    source: m.source, evidenceDigest: digestOf(m), rates: Object.fromEntries(Object.entries(m.microsPerMTok).map(([k, micros]) => [k, { micros, per: 1_000_000 }])),
  });
}
