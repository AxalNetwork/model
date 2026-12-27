import type { ErrorCode, ResourceKind, TargetView } from '../architecture/types.ts';
import { JURISDICTIONS } from '../architecture/types.ts';
import type { Gap, InventoryNode, InventorySource } from './inventory.ts';

/**
 * How much is known about one kind of resource.
 * `read`: every read was finished. `partial`: some were. `failed`: none was. `denied`: the credential, its
 * permission or the plan does not allow it. `not_granted`: this session may not use the operation.
 * `not_in_profile`: the project names no such resource. `not_asked`: it needs an option of the caller.
 * `unsupported`: this package has no operation for the product.
 */
export type CoverageState = 'read' | 'partial' | 'failed' | 'denied' | 'not_granted' | 'not_in_profile' | 'not_asked' | 'unsupported';
export type KindCoverage = {
  target: string; kind: string; /** The jurisdiction of R2. */ about: string | null; state: CoverageState;
  /** Reads that were needed and reads that were finished. A listing over several pages is one read. */
  asked: number; answered: number;
  /** What was found. Null when nobody could know, which is not zero. For an unsupported product: the bindings that name it. */
  found: number | null;
  codes: Gap['code'][];
};

const DENIED: ReadonlySet<string> = new Set<ErrorCode>(['PROVIDER_AUTH', 'CREDENTIAL_SCOPE', 'CREDENTIAL_UNAVAILABLE', 'NOT_ENTITLED']);
const KIND_LISTS: Readonly<Record<Exclude<ResourceKind, 'r2'>, string>> = {
  zone: 'zones.list', worker: 'workers.list', d1: 'd1.list', kv: 'kv.list', queue: 'queues.list', durable_object: 'durable_objects.list', vectorize: 'vectorize.list', ai_gateway: 'ai_gateway.list', workflow: 'workflows.list', container: 'containers.list',
};
/** Reads that belong to a Worker, a zone or a queue. Each is needed once for every parent that was found. */
const DETAILS: readonly { kind: string; operation: string; parent: ResourceKind | null; /** Also needs a Worker in the profile. */ workers?: true }[] = [
  { kind: 'dns_record', operation: 'dns.records.list', parent: 'zone' }, { kind: 'route', operation: 'workers.routes.list', parent: 'zone', workers: true },
  { kind: 'binding', operation: 'workers.settings.get', parent: 'worker' }, { kind: 'schedule', operation: 'workers.schedules.list', parent: 'worker' },
  { kind: 'custom_domain', operation: 'workers.domains.list', parent: null, workers: true }, { kind: 'deployment', operation: 'workers.deployments.list', parent: 'worker' },
  { kind: 'queue_consumer', operation: 'queues.consumers.list', parent: 'queue' },
];
/** Products that Workers can be bound to and that no operation reads, with the types of their bindings. */
export const UNSUPPORTED_PRODUCTS: Readonly<Record<string, readonly string[]>> = {
  hyperdrive: ['hyperdrive'], pipelines: ['pipelines'], secrets_store: ['secrets_store_secret'], analytics_engine: ['analytics_engine'], dispatch_namespace: ['dispatch_namespace'], mtls_certificate: ['mtls_certificate'], pages: [],
};

const stateOf = (asked: number, answered: number, codes: readonly string[]): CoverageState =>
  answered === asked ? 'read' : answered > 0 ? 'partial' : codes.every((c) => c === 'NOT_DISCOVERED') ? 'not_granted' : codes.every((c) => DENIED.has(c)) ? 'denied' : 'failed';

/** One row for each kind and target. A kind without a row does not exist here, so a reader never has to guess why something is absent. */
export function coverageRows(at: { views: readonly TargetView[]; nodes: readonly InventoryNode[]; sources: readonly InventorySource[]; gaps: readonly Gap[]; deployments: boolean }): KindCoverage[] {
  return at.views.flatMap(({ target, resources, r2 = {} }) => {
    const nodes = at.nodes.filter((n) => n.target === target);
    const count = (kind: string): number => nodes.filter((n) => n.kind === kind).length;
    const row = (kind: string, about: string | null, operation: string, where: string | null | undefined, found: () => number): KindCoverage => {
      const mine = <T extends Gap | InventorySource>(list: readonly T[]): T[] => list.filter((x) => x.target === target && x.operation === operation && (where === undefined || x.about === where));
      const answered = mine(at.sources).length; const failed = mine(at.gaps);
      const codes = [...new Set(failed.map((g) => g.code))].sort(); const asked = answered + failed.length;
      return { target, kind, about, state: stateOf(asked, answered, codes), asked, answered, found: answered > 0 || asked === 0 ? found() : null, codes };
    };
    const without = (kind: string, state: CoverageState, about: string | null = null, found: number | null = null): KindCoverage => ({ target, kind, about, state, asked: 0, answered: 0, found, codes: [] });
    const allowed = (kind: ResourceKind): boolean => (resources[kind]?.length ?? 0) > 0;
    const parents = (kind: ResourceKind): KindCoverage => row(kind, null, KIND_LISTS[kind as Exclude<ResourceKind, 'r2'>], null, () => count(kind));

    const lists = (Object.keys(KIND_LISTS) as ResourceKind[]).map((kind) => (allowed(kind) ? parents(kind) : without(kind, 'not_in_profile')));
    const buckets = allowed('r2') ? JURISDICTIONS.map((j) => (r2[j]?.length ? row('r2', j, 'r2.list', j === 'default' ? null : j, () => nodes.filter((n) => n.kind === 'r2' && placeOf(n) === j).length) : without('r2', 'not_in_profile', j))) : [without('r2', 'not_in_profile')];
    const details = DETAILS.map(({ kind, operation, parent, workers }) => {
      if (kind === 'deployment' && !at.deployments) return without(kind, 'not_asked');
      if ((parent && !allowed(parent)) || (workers && !allowed('worker'))) return without(kind, 'not_in_profile');
      const above = parent ? parents(parent) : null;
      // Without its parents, nobody knows how many of these there are.
      if (above && above.found === null) return { ...without(kind, above.state), codes: above.codes };
      const items = at.sources.filter((s) => s.target === target && s.operation === operation).reduce((n, s) => n + s.items, 0);
      return row(kind, null, operation, undefined, () => (kind === 'dns_record' ? count(kind) : kind === 'binding' ? bindingsOf(nodes).length : items));
    });
    const known = nodes.some((n) => n.kind === 'worker' && 'bindings' in n.attributes);
    const unsupported = Object.entries(UNSUPPORTED_PRODUCTS).map(([kind, types]) => without(kind, 'unsupported', null, known && types.length ? bindingsOf(nodes).filter((b) => types.includes(b.type)).length : null));
    return [row('account', null, 'account.get', null, () => count('account')), ...lists, ...buckets, ...details, ...unsupported];
  }).sort((a, b) => { const [x, y] = [a, b].map((r) => `${r.target} ${r.kind} ${r.about ?? ''}`) as [string, string]; return x < y ? -1 : 1; });
}

export type NamedBinding = { worker: string; name: string; type: string };
export const bindingsOf = (nodes: readonly InventoryNode[]): NamedBinding[] => nodes.flatMap((n) => (n.kind === 'worker' && Array.isArray(n.attributes['bindings']) ? (n.attributes['bindings'] as Record<string, unknown>[]).map((b) => ({ worker: n.id, name: String(b['name']), type: String(b['type']) })) : []));
/** The jurisdiction of a bucket is part of its id. */
export const placeOf = (n: Pick<InventoryNode, 'id' | 'target' | 'name'>): string => { const rest = n.id.slice(`${n.target}/r2/`.length); return rest === n.name ? 'default' : rest.slice(0, rest.length - n.name.length - 1); };
