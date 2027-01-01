/** Generated inventories for size tests. Everything in them is invented: no account was read. */
import { digestOf, sha256, toUtc } from '../contracts.ts';
import type { Inventory, InventoryEdge, InventoryNode } from '../inventory/inventory.ts';
import { LIST_OF, scopeOf } from '../inventory/scope.ts';

export type Shape = { /** Number of resources. One in five is a Worker, the others are KV namespaces. */ size: number; /** Start of the read. */ at: number; /** Leaves out these numbers. */ without?: readonly number[]; /** Every Worker also binds the same namespace, so one place in the graph is very wide. */ hub?: boolean };
/** An inventory of the requested size that is complete and agrees with its digest. Each Worker binds the four namespaces that follow it. */
export function syntheticInventory({ size, at, without = [], hub = false }: Shape): Inventory {
  const time = toUtc(at); const gone = new Set(without); const digest = digestOf(['synthetic', at]); const pad = (n: number): string => String(n).padStart(6, '0');
  const nodes: InventoryNode[] = [{ id: 'main/account/main', kind: 'account', target: 'main', environment: 'development', name: 'main', providerId: null, changedOn: null, attributes: { name: 'synthetic', type: 'standard' }, source: 'main/account.get' }]; const edges: InventoryEdge[] = [];
  for (let n = 0; n < size; n += 1) {
    if (gone.has(n)) continue;
    const kind = n % 5 === 0 ? 'worker' as const : 'kv' as const; const id = `main/${kind}/r${pad(n)}`;
    const bound = kind === 'worker' ? [...[1, 2, 3, 4].map((k) => n + k).filter((k) => k < size && !gone.has(k)), ...(hub ? [1] : [])] : [];
    nodes.push({ id, kind, target: 'main', environment: 'development', name: `r${pad(n)}`, providerId: `synthetic-${pad(n)}`, changedOn: null, attributes: kind === 'worker' ? { bindings: bound.map((k, i) => ({ type: 'kv_namespace', name: `B${i}`, resource: `r${pad(k)}` })) } : {}, source: `main/${LIST_OF[kind]}` });
    for (const [i, k] of bound.entries()) edges.push({ from: id, to: `main/kv/r${pad(k)}`, type: 'binds', label: `B${i}`, kind: 'kv', state: 'resolved', source: `main/workers.settings.get/r${pad(n)}` });
  }
  const operations = ['account.get', 'workers.list', 'workers.settings.get', 'kv.list'];
  const sources = [...operations.filter((o) => o !== 'workers.settings.get').map((o) => ({ id: `main/${o}`, operation: o, about: null })), ...nodes.filter((n) => n.kind === 'worker').map((n) => ({ id: `main/workers.settings.get/${n.name}`, operation: 'workers.settings.get', about: n.name }))]
    .map((s) => ({ ...s, target: 'main', observedAt: time, receipts: [`${time} ${s.id}`], itemsDigest: s.operation === 'account.get' ? sha256('synthetic account') : digest, items: 1, coverage: 'account' as const }));
  const content = { nodes, edges, gaps: [], conflicts: [], coverageGaps: [] };
  const sort = <T>(list: T[], key: (x: T) => string): T[] => list.map((x) => [key(x), x] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, x]) => x);
  sort(nodes, (n) => n.id).forEach((n, i) => { nodes[i] = n; }); sort(edges, (e) => `${e.from} ${e.type} ${e.label} ${e.to ?? ''}`).forEach((e, i) => { edges[i] = e; });
  return {
    schemaVersion: '1.4.0', kind: 'CloudflareInventory', project: 'synthetic', registryDigest: digestOf('synthetic registry'), startedAt: time, finishedAt: time, ...content, sources, flags: [], coverage: [], complete: true, contentDigest: digestOf(content),
    scopes: [scopeOf({ target: 'main', environment: 'development', resources: { worker: '*', kv: '*' } }, operations, false, sha256('synthetic account metadata'), sha256('synthetic account binding'))],
  } as unknown as Inventory;
}
