import { AxalError } from '../contracts.ts';
import { bindingsOf, type KindCoverage } from './coverage.ts';
import { nodeIdOf, type Inventory, type InventoryEdge, type InventoryNode, type NodeKind } from './inventory.ts';

// The comparison lives in its own file. Callers that import it from here go on working.
export { compareInventories, type InventoryDifference, type NodeChange } from './compare.ts';

/** Why an absence is not proven. Each of these could hide a reference. */
export type Doubt =
  | 'WORKERS_NOT_READ' // the list of Workers is missing
  | 'WORKERS_OUTSIDE_PROFILE' // the profile names some Workers, so others may exist
  | 'BINDINGS_NOT_READ' // the settings of a Worker are missing
  | 'TRIGGERS_NOT_READ' // routes, custom domains or queue consumers are missing
  | 'ZONES_OUTSIDE_PROFILE' // a profile always names its zones, so a route in another zone of the account can exist
  | 'REFERENCE_UNRESOLVED'; // something names a resource of this kind that could not be resolved
/** Kinds that something else has to use before they do anything. */
const USED_BY_OTHERS: ReadonlySet<NodeKind> = new Set(['d1', 'kv', 'r2', 'queue', 'vectorize', 'durable_object', 'workflow']);
const row = (i: Inventory, target: string, kind: string): KindCoverage | undefined => i.coverage.find((c) => c.target === target && c.kind === kind);

/** Places with an open reference, as `target/kind`, and the only candidate of each, or `?`. Worked out once for each inventory. */
const openReferences = (i: Inventory): ReadonlySet<string> => new Set(i.edges.flatMap((e) => (e.state === 'configured' ? [`${e.from.slice(0, e.from.indexOf('/'))}/${e.kind} ${e.to ?? '?'}`] : [])));
/** What could hide a reference to this resource. Empty means that there is no other reference in what Cloudflare lists. */
function doubts(i: Inventory, node: InventoryNode, open: ReadonlySet<string>): Doubt[] {
  // Nothing refers to a zone, a DNS record, a container or an account.
  if (node.kind !== 'worker' && !USED_BY_OTHERS.has(node.kind)) return [];
  const source = (operation: string): Inventory['sources'][number] | undefined => i.sources.find((s) => s.target === node.target && s.operation === operation);
  const list = source('workers.list');
  const triggers = node.kind === 'worker' ? ['route', 'custom_domain', 'queue_consumer'] : node.kind === 'queue' ? ['queue_consumer'] : [];
  return [
    ...(list ? (list.coverage === 'listed' ? ['WORKERS_OUTSIDE_PROFILE' as const] : []) : ['WORKERS_NOT_READ' as const]),
    ...(list && row(i, node.target, 'binding')?.state !== 'read' ? ['BINDINGS_NOT_READ' as const] : []),
    ...(triggers.some((kind) => row(i, node.target, kind)?.state !== 'read') ? ['TRIGGERS_NOT_READ' as const] : []),
    ...(node.kind === 'worker' && source('zones.list')?.coverage !== 'account' ? ['ZONES_OUTSIDE_PROFILE' as const] : []),
    ...([node.id, '?'].some((to) => open.has(`${node.target}/${node.kind} ${to}`)) ? ['REFERENCE_UNRESOLVED' as const] : []),
  ];
}

export type Impact = { node: string; /** Everything that needs the node, directly or through others, nearest first. */ dependents: { id: string; distance: number; through: InventoryEdge['type'] }[]; /** Null when the list is proven complete. */ open: Doubt[] | null };
/**
 * What could break when this resource changes. Every edge points from what needs to what is needed. An
 * unproven answer names its doubts: a change plan has to treat it as "at least these".
 */
export function impactOf(inventory: Inventory, id: string): Impact {
  const nodes = new Map(inventory.nodes.map((n) => [n.id, n])); const node = nodes.get(id);
  if (!node) throw new AxalError('NODE_UNKNOWN', 'the inventory has no such resource');
  // A `configured` edge with one candidate counts: this lists what could break.
  const into = new Map<string, InventoryEdge[]>(); for (const e of inventory.edges) if (e.to !== null) { const list = into.get(e.to); if (list) list.push(e); else into.set(e.to, [e]); }
  const found = new Map<string, Impact['dependents'][number]>();
  for (let level = [id], distance = 1; level.length > 0; distance += 1) {
    const next: string[] = [];
    for (const to of level) for (const e of into.get(to) ?? []) if (e.from !== id && !found.has(e.from)) { found.set(e.from, { id: e.from, distance, through: e.type }); next.push(e.from); }
    level = next;
  }
  const references = openReferences(inventory);
  const open = [...new Set([node, ...[...found.keys()].flatMap((k) => nodes.get(k) ?? [])].flatMap((n) => doubts(inventory, n, references)))].sort();
  return { node: id, dependents: [...found.values()].sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1)), open: open.length ? open : null };
}

export type Unreferenced = { node: string; state: 'unreferenced' | 'unproven'; doubts: Doubt[] };
/**
 * Resources that no Worker is bound to. `unreferenced` is a fact about bindings only. The resource can
 * still be used over an API or S3, so this is a question for its owner and never a reason to delete it.
 */
export function unreferenced(inventory: Inventory): Unreferenced[] {
  const used = new Set(inventory.edges.flatMap((e) => (e.to !== null && e.state === 'resolved' && (e.type === 'binds' || e.type === 'dead_letters_to') && e.to !== e.from ? [e.to] : [])));
  const references = openReferences(inventory);
  return inventory.nodes.filter((n) => USED_BY_OTHERS.has(n.kind) && !used.has(n.id)).map((n) => { const list = doubts(inventory, n, references); return { node: n.id, state: list.length ? 'unproven' as const : 'unreferenced' as const, doubts: list }; });
}

/** One binding that somebody intended, for example from a Wrangler file. `resource` is a name, never an id or a value. */
export type IntendedBinding = { target: string; worker: string; name: string; type: string; resource?: { kind: NodeKind; name: string; jurisdiction?: string } };
export type BindingState =
  | 'matches' | 'missing' | 'type_differs' | 'resource_differs'
  /** The type is right. What it points at was not read, is ambiguous, or belongs to a product without an operation. */
  | 'resource_unproven'
  /** The settings of the Worker were not read. */
  | 'unavailable'
  /** Cloudflare has it and nobody intended it. */
  | 'unexpected';
/** Compares bindings that were intended with those that were read, for every Worker that the intention names. */
export function reconcileBindings(intended: readonly IntendedBinding[], inventory: Inventory): { worker: string; name: string; state: BindingState }[] {
  const key = (worker: string, name: string): string => `${worker} ${name}`;
  const actual = new Map(bindingsOf(inventory.nodes).map((b) => [key(b.worker, b.name), b]));
  const known = new Set(inventory.nodes.filter((n) => 'bindings' in n.attributes).map((n) => n.id));
  const workers = new Set(intended.map((b) => `${b.target}/worker/${b.worker}`));
  const edges = new Map<string, InventoryEdge>(); for (const e of inventory.edges) if (e.type === 'binds' && !edges.has(key(e.from, e.label))) edges.set(key(e.from, e.label), e);
  const nodes = new Map(inventory.nodes.map((n) => [n.id, n]));
  const dangling = new Set(inventory.conflicts.flatMap((c) => (c.code === 'DANGLING_REFERENCE' && c.detail.startsWith('binds ') ? [key(c.node, c.detail.slice(6, c.detail.lastIndexOf(' names a ')))] : [])));
  const seen = new Set<string>();
  const wanted = intended.map((b) => {
    const worker = `${b.target}/worker/${b.worker}`; const id = key(worker, b.name);
    if (seen.has(id)) throw new AxalError('INTENTION_AMBIGUOUS', 'the intention names one binding twice');
    seen.add(id);
    const found = actual.get(id);
    const state = ((): BindingState => {
      if (!known.has(worker)) return 'unavailable';
      if (!found) return 'missing';
      if (found.type !== b.type) return 'type_differs';
      if (!b.resource) return 'matches';
      const { kind, name, jurisdiction } = b.resource;
      const edge = edges.get(id);
      if (!edge) return dangling.has(id) ? 'resource_differs' : 'resource_unproven';
      if (edge.to === null || edge.state !== 'resolved') return 'resource_unproven';
      const node = nodes.get(edge.to);
      if (node?.kind !== kind || node.name !== name) return 'resource_differs';
      // A Wrangler file without a jurisdiction means the default one, so a bucket of that name elsewhere is another bucket.
      return edge.to === nodeIdOf({ target: b.target, kind, name, ...(jurisdiction === undefined ? {} : { jurisdiction }) }) ? 'matches' : 'resource_differs';
    })();
    return { worker, name: b.name, state };
  });
  const extra = [...actual.values()].filter((b) => workers.has(b.worker) && !seen.has(key(b.worker, b.name))).map((b) => ({ worker: b.worker, name: b.name, state: 'unexpected' as const }));
  return [...wanted, ...extra].sort((a, b) => (key(a.worker, a.name) < key(b.worker, b.name) ? -1 : 1));
}
