import type { ChangeKind, Recovery } from './contract.ts';

type KindRule = { impact: 'low' | 'high' | 'irreversible'; owner: string; /** Why it never runs here, or null. */ never: string | null; recovery: Recovery; maxAgeMs: number };
const HOUR = 3_600_000;
const undo: Recovery = { mode: 'compensate', note: 'The steps are undone in reverse order, then the old state is read back.' };
const back: Recovery = { mode: 'rollback', note: 'The previous version gets all traffic again. Data is not rolled back.' };
const stop = (note: string): Recovery => ({ mode: 'stop', note });

/** One row for each kind of change. An unknown kind has no row and is refused. */
export const KIND_RULES: Readonly<Record<ChangeKind, KindRule>> = {
  'worker.deploy': { impact: 'low', owner: 'release-operator', never: null, recovery: back, maxAgeMs: 4 * HOUR },
  'worker.promote': { impact: 'low', owner: 'release-operator', never: null, recovery: back, maxAgeMs: 4 * HOUR },
  'worker.rollback': { impact: 'low', owner: 'release-operator', never: null, recovery: back, maxAgeMs: HOUR },
  'binding.set': { impact: 'low', owner: 'platform-operator', never: null, recovery: back, maxAgeMs: 4 * HOUR },
  'route.set': { impact: 'low', owner: 'platform-operator', never: null, recovery: undo, maxAgeMs: 4 * HOUR },
  'queue.set': { impact: 'low', owner: 'platform-operator', never: null, recovery: undo, maxAgeMs: 4 * HOUR },
  'storage.create': { impact: 'low', owner: 'platform-operator', never: null, recovery: stop('An empty store can stay. Deleting it is not allowed here.'), maxAgeMs: 4 * HOUR },
  'database.migrate': { impact: 'irreversible', owner: 'data-operator', never: 'MIGRATIONS_DISABLED', recovery: stop('A Worker rollback does not undo a migration. A restore replaces all data since the bookmark.'), maxAgeMs: HOUR },
  'database.restore': { impact: 'irreversible', owner: 'data-operator', never: 'RESTORE_DISABLED', recovery: stop('A restore overwrites the database and cancels running queries. Keep the bookmark it returns.'), maxAgeMs: HOUR },
  'dns.set': { impact: 'high', owner: 'platform-operator', never: 'DNS_DISABLED', recovery: stop('Resolvers keep the old answer until its TTL ends.'), maxAgeMs: HOUR },
  'access.set': { impact: 'high', owner: 'security-operator', never: 'ACCESS_DISABLED', recovery: stop('Sessions that started before the change stay valid until they end or are revoked.'), maxAgeMs: HOUR },
  'waf.set': { impact: 'high', owner: 'security-operator', never: 'WAF_DISABLED', recovery: stop('Restore the previous version of the ruleset.'), maxAgeMs: HOUR },
  'secret.set': { impact: 'irreversible', owner: 'security-operator', never: 'SECRETS_DISABLED', recovery: stop('The old value cannot be read back.'), maxAgeMs: HOUR },
  'resource.delete': { impact: 'irreversible', owner: 'platform-operator', never: 'DELETION_DISABLED', recovery: stop('Deleted data does not come back.'), maxAgeMs: HOUR },
};
