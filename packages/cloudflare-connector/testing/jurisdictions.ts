/**
 * A connector whose `r2.list` takes a jurisdiction. The shared one gets that input from its owner (#33, #66).
 * Everything else goes to the real connector. The cursors of all jurisdictions look the same on purpose.
 */
import type { Answer, Connector, ErrorCode, Item } from '../architecture/types.ts';
import { ERRORS } from '../architecture/types.ts';
import { R2_JURISDICTIONS, type R2Jurisdiction } from '../inventory/inventory.ts';

export type BucketStore = Partial<Record<R2Jurisdiction, readonly string[]>>;
export type JurisdictionFault = ErrorCode | 'IGNORED' | 'FAILS_ON_PAGE_2' | 'SAME_CURSOR';
export function withJurisdictions(inner: Connector, buckets: BucketStore, faults: Partial<Record<R2Jurisdiction, JurisdictionFault>> = {}): { connector: Connector; asked: string[] } {
  const asked: string[] = [];
  const no = (code: ErrorCode): Answer => ({ ok: false, code, message: ERRORS[code], retryable: false, retryAfterMs: null, providerCodes: [], receipt: null });
  const connector: Connector = {
    project: inner.project, registryDigest: inner.registryDigest, targets: () => inner.targets(),
    discover: () => inner.discover().map((d) => (d.operation.id === 'r2.list' ? { ...d, operation: { ...d.operation, input: { ...d.operation.input, jurisdiction: { type: 'enum', values: [...R2_JURISDICTIONS], query: 'jurisdiction', optional: true, description: 'Where the buckets are kept.' } } } } : d)),
    async invoke(id, input, options) {
      if (id !== 'r2.list') return inner.invoke(id, input, options);
      const { target, jurisdiction, cursor } = input as { target: string; jurisdiction: R2Jurisdiction; cursor?: string };
      asked.push(jurisdiction);
      const fault = faults[jurisdiction]; const from = cursor === undefined ? 0 : Number(cursor.slice(5));
      if (fault === 'FAILS_ON_PAGE_2') { if (from > 0) return no('PROVIDER_UNAVAILABLE'); } else if (fault !== undefined && fault !== 'IGNORED' && fault !== 'SAME_CURSOR') return no(fault);
      const served = fault === 'IGNORED' ? 'default' : jurisdiction; const all = buckets[served] ?? [];
      const items: Item[] = all.slice(from, from + 2).map((name) => ({ name, location: 'weur', storageClass: 'Standard', jurisdiction: served, createdOn: '2026-12-01T00:00:00.000Z' }));
      const next = fault === 'SAME_CURSOR' ? 'page-0' : from + 2 < all.length ? `page-${from + 2}` : null;
      return { ok: true, receipt: `sha256:${'0'.repeat(64)}`, data: { trust: 'untrusted', operation: id, target, environment: 'production', items, page: { nextCursor: next, complete: next === null }, coverage: 'account', flags: [], observedAt: '2026-12-24T12:00:00.000Z' } };
    },
  };
  return { connector, asked };
}
