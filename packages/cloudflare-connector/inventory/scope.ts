import { digestOf } from '../contracts.ts';
import type { Environment, TargetView } from '../architecture/types.ts';
import type { InventoryNode, NodeKind } from './inventory.ts';

/** What one target was allowed to be asked when an inventory was read. Two inventories can only be compared where this is equal. */
export type InventoryScope = {
  target: string; environment: Environment;
  /** `*` or the names that the profile allows, for each kind. R2 has one entry for each jurisdiction, such as `r2/eu`. */
  resources: Record<string, '*' | string[]>;
  /** The operations that the session could use on this target. */
  operations: string[];
  /** Whether the read also asked for deployments. */
  deployments: boolean;
  /** Digest of what the provider says about the account itself. Null when it was not read, so nobody knows which account this was. */
  account: string | null;
  /** Stable account identity verified and scoped by the trusted host, independent of display metadata. */
  accountBinding?: string;
  /** Digest of the authorized request scope, including the host binding when supplied. */
  fingerprint: string;
};
const fingerprintOf = ({ target, environment, resources, operations, deployments, accountBinding }: Omit<InventoryScope, 'fingerprint' | 'account'>): string => digestOf({ target, environment, resources, operations, deployments, ...(accountBinding === undefined ? {} : { accountBinding }) });
export const intactScope = (s: InventoryScope): boolean => (s.accountBinding === undefined || /^sha256:[0-9a-f]{64}$/.test(s.accountBinding)) && fingerprintOf(s) === s.fingerprint;

export function scopeOf(view: TargetView, operations: readonly string[], deployments: boolean, account: string | null, accountBinding?: string): InventoryScope {
  const list = (v: '*' | readonly string[]): '*' | string[] => (v === '*' ? '*' : [...new Set(v)].sort());
  const resources = Object.fromEntries([
    ...Object.entries(view.resources).filter(([kind]) => kind !== 'r2').map(([kind, v]) => [kind, list(v)] as const),
    ...Object.entries(view.r2 ?? {}).map(([place, v]) => [`r2/${place}`, list(v)] as const),
  ].filter(([, v]) => v.length > 0).sort(([a], [b]) => (a < b ? -1 : 1))) as InventoryScope['resources'];
  const body = { target: view.target, environment: view.environment, resources, operations: [...operations].sort(), deployments, ...(accountBinding === undefined ? {} : { accountBinding }) };
  return { ...body, account, fingerprint: fingerprintOf(body) };
}

export const LIST_OF: Readonly<Record<NodeKind, string>> = {
  account: 'account.get', zone: 'zones.list', dns_record: 'dns.records.list', worker: 'workers.list', d1: 'd1.list', r2: 'r2.list', kv: 'kv.list', queue: 'queues.list', durable_object: 'durable_objects.list',
  vectorize: 'vectorize.list', ai_gateway: 'ai_gateway.list', workflow: 'workflows.list', container: 'containers.list',
};
/** The entry of `resources` that decides about a node. DNS records follow their zones. An account has none. */
const entryOf = (n: InventoryNode, place: string): string | null => (n.kind === 'account' ? null : n.kind === 'dns_record' ? 'zone' : n.kind === 'r2' ? `r2/${place}` : n.kind);

export type ScopeDoubt =
  // The session may not see the resource now. Its name is left out.
  | 'TARGET_NOT_IN_SCOPE' | 'NOT_GRANTED' | 'OUT_OF_SCOPE' | 'ACCOUNT_CHANGED'
  // The two reads asked different questions, or nobody knows whether they asked the same account.
  | 'ENVIRONMENT_CHANGED' | 'SCOPE_CHANGED' | 'ACCOUNT_NOT_PROVEN';
export const HIDES: ReadonlySet<string> = new Set<ScopeDoubt>(['TARGET_NOT_IN_SCOPE', 'NOT_GRANTED', 'OUT_OF_SCOPE', 'ACCOUNT_CHANGED']);
/**
 * Why a node that one inventory found cannot be looked up in the other one. Empty means that both reads had
 * the same question about it. The answer for a kind is worked out once, so ten thousand names cost no more than ten.
 */
export function sameAccount(a: InventoryScope, b: InventoryScope): boolean | null {
  if (a.accountBinding !== undefined && b.accountBinding !== undefined) return a.accountBinding === b.accountBinding;
  if (a.account === null || b.account === null) return null;
  return a.account !== b.account ? false : null;
}

export function scopeCheck(seen: readonly InventoryScope[], other: readonly InventoryScope[], requireAccountBinding = false): (n: InventoryNode, place: string) => ScopeDoubt[] {
  const paired = [seen, other].map((scopes) => new Map(scopes.map((s) => [s.target, s])));
  const kinds = new Map<string, { names: '*' | ReadonlySet<string>; doubts: ScopeDoubt[] }>();
  const about = (n: InventoryNode, place: string): { names: '*' | ReadonlySet<string>; doubts: ScopeDoubt[] } => {
    const [a, b] = paired.map((scopes) => scopes.get(n.target));
    if (!a || !b) return { names: '*', doubts: ['TARGET_NOT_IN_SCOPE'] };
    const entry = entryOf(n, place); const allowed = entry === null ? '*' : b.resources[entry];
    const operations = n.kind === 'dns_record' ? [LIST_OF.zone, LIST_OF.dns_record] : [LIST_OF[n.kind]];
    const identity = sameAccount(a, b);
    return {
      names: allowed === '*' ? '*' : new Set(allowed ?? []),
      doubts: [
        ...(identity === false ? ['ACCOUNT_CHANGED' as const] : []),
        ...(operations.every((o) => b.operations.includes(o)) ? [] : ['NOT_GRANTED' as const]),
        ...(allowed === undefined ? ['OUT_OF_SCOPE' as const] : []),
        ...(a.environment === b.environment ? [] : ['ENVIRONMENT_CHANGED' as const]),
        ...((entry !== null && allowed !== undefined && digestOf(a.resources[entry] ?? null) !== digestOf(allowed)) ||
          (requireAccountBinding && a.environment === b.environment && identity !== false && a.fingerprint !== b.fingerprint) ? ['SCOPE_CHANGED' as const] : []),
        ...(identity === null && (requireAccountBinding || a.account === null || b.account === null) ? ['ACCOUNT_NOT_PROVEN' as const] : []),
      ],
    };
  };
  return (n, place) => {
    const key = `${n.target} ${n.kind} ${place}`; let kind = kinds.get(key); if (!kind) { kind = about(n, place); kinds.set(key, kind); }
    const name = n.kind === 'dns_record' ? n.source.slice(`${n.target}/${LIST_OF.dns_record}/`.length) : n.name;
    return kind.names === '*' || kind.names.has(name) || kind.doubts.includes('OUT_OF_SCOPE') ? kind.doubts : ['OUT_OF_SCOPE', ...kind.doubts];
  };
}
