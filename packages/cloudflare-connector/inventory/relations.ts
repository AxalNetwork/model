import { AxalError, digestOf } from '../contracts.ts';
import type { JsonValue } from '../architecture/types.ts';
import { bindingsOf, type KindCoverage } from './coverage.ts';
import { nodeIdOf, type Inventory, type InventoryEdge, type InventoryNode, type NodeKind } from './inventory.ts';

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

/** What could hide a reference to this resource. Empty means that there is no other reference in what Cloudflare lists. */
function doubts(i: Inventory, node: InventoryNode): Doubt[] {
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
    ...(i.edges.some((e) => e.state === 'configured' && e.kind === node.kind && e.from.startsWith(`${node.target}/`) && (e.to === null || e.to === node.id)) ? ['REFERENCE_UNRESOLVED' as const] : []),
  ];
}

export type Impact = { node: string; /** Everything that needs the node, directly or through others, nearest first. */ dependents: { id: string; distance: number; through: InventoryEdge['type'] }[]; /** Null when the list is proven complete. */ open: Doubt[] | null };
/**
 * What could break when this resource changes. Every edge points from what needs to what is needed. An
 * unproven answer names its doubts: a change plan has to treat it as "at least these".
 */
export function impactOf(inventory: Inventory, id: string): Impact {
  const node = inventory.nodes.find((n) => n.id === id);
  if (!node) throw new AxalError('NODE_UNKNOWN', 'the inventory has no such resource');
  const found = new Map<string, Impact['dependents'][number]>();
  for (let level = [id], distance = 1; level.length > 0; distance += 1) {
    const next: string[] = [];
    // A `configured` edge with one candidate counts: this lists what could break.
    for (const e of inventory.edges) if (e.to !== null && level.includes(e.to) && e.from !== id && !found.has(e.from)) { found.set(e.from, { id: e.from, distance, through: e.type }); next.push(e.from); }
    level = next;
  }
  const open = [...new Set([node, ...[...found.keys()].flatMap((k) => inventory.nodes.filter((n) => n.id === k))].flatMap((n) => doubts(inventory, n)))].sort();
  return { node: id, dependents: [...found.values()].sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1)), open: open.length ? open : null };
}

export type Unreferenced = { node: string; state: 'unreferenced' | 'unproven'; doubts: Doubt[] };
/**
 * Resources that no Worker is bound to. `unreferenced` is a fact about bindings only. The resource can
 * still be used over an API or S3, so this is a question for its owner and never a reason to delete it.
 */
export function unreferenced(inventory: Inventory): Unreferenced[] {
  const used = new Set(inventory.edges.flatMap((e) => (e.to !== null && e.state === 'resolved' && (e.type === 'binds' || e.type === 'dead_letters_to') && e.to !== e.from ? [e.to] : [])));
  return inventory.nodes.filter((n) => USED_BY_OTHERS.has(n.kind) && !used.has(n.id)).map((n) => { const list = doubts(inventory, n); return { node: n.id, state: list.length ? 'unproven' as const : 'unreferenced' as const, doubts: list }; });
}

export type NodeChange = { node: string; fields: { field: string; before: JsonValue; after: JsonValue }[] };
export type InventoryDifference = {
  project: string; before: { digest: string; finishedAt: string }; after: { digest: string; finishedAt: string };
  added: string[]; removed: string[]; changed: NodeChange[];
  addedEdges: string[]; removedEdges: string[];
  /** Present in one inventory, while the other did not read that list. Nothing is known about a change. */
  unknown: string[];
  /** Every difference is known. */
  complete: boolean;
};
const edgeId = (e: InventoryEdge): string => `${e.from} ${e.type} ${e.label}`;
const edgeText = (e: InventoryEdge): string => `${edgeId(e)} ${e.to ?? (e.state === 'outside' ? 'outside' : '?')}`;
/** What changed between two reads of one project. It says what is different, and not who changed it or why. */
export function compareInventories(before: Inventory, after: Inventory): InventoryDifference {
  if (before.project !== after.project || before.schemaVersion !== after.schemaVersion || before.registryDigest !== after.registryDigest) throw new AxalError('INVENTORIES_NOT_COMPARABLE', 'the inventories are of another project or were read with another contract');
  if (before.finishedAt > after.startedAt) throw new AxalError('INVENTORIES_OUT_OF_ORDER', 'the first inventory has to end before the second one starts');
  const read = (i: Inventory): Set<string> => new Set(i.sources.map((s) => s.id));
  const [old, now] = [read(before), read(after)];
  const [a, b] = [before, after].map((i) => new Map(i.nodes.map((n) => [n.id, n]))) as [Map<string, InventoryNode>, Map<string, InventoryNode>];
  const out: InventoryDifference = { project: before.project, before: { digest: before.contentDigest, finishedAt: before.finishedAt }, after: { digest: after.contentDigest, finishedAt: after.finishedAt }, added: [], removed: [], changed: [], addedEdges: [], removedEdges: [], unknown: [], complete: false };
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const [x, y] = [a.get(id), b.get(id)];
    if (!x || !y) { const there = (x ?? y) as InventoryNode; (!(x ? now : old).has(there.source) ? out.unknown : x ? out.removed : out.added).push(id); continue; }
    // The list of Workers and the settings both name some fields. Without the settings, an older value of the list would look like a change.
    if ('bindings' in x.attributes !== 'bindings' in y.attributes) { out.unknown.push(id); continue; }
    const flat = (n: InventoryNode): Record<string, JsonValue> => ({ ...n.attributes, providerId: n.providerId, changedOn: n.changedOn });
    const [p, q] = [flat(x), flat(y)];
    const fields = [...new Set([...Object.keys(p), ...Object.keys(q)])].sort().filter((f) => digestOf(p[f] ?? null) !== digestOf(q[f] ?? null));
    // A field that one side never read is no change of the resource.
    const known = fields.filter((f) => f in p && f in q);
    if (known.length) out.changed.push({ node: id, fields: known.map((field) => ({ field, before: p[field] ?? null, after: q[field] ?? null })) });
    if (fields.length > known.length) out.unknown.push(id);
  }
  // Two routes of one zone can have one label, so an edge is compared with all edges of its place.
  const places = [...before.edges, ...after.edges].reduce((all, x) => all.set(edgeId(x), x.source), new Map<string, string>());
  for (const [place, source] of places) {
    const [p, q] = [before, after].map((i) => i.edges.filter((x) => edgeId(x) === place)) as [InventoryEdge[], InventoryEdge[]];
    const gone = p.filter((x) => !q.some((y) => edgeText(y) === edgeText(x))); const fresh = q.filter((x) => !p.some((y) => edgeText(y) === edgeText(x)));
    if (gone.length + fresh.length === 0) continue;
    // Not read on one side, or the name is the same and only one side could resolve it.
    if (!old.has(source) || !now.has(source) || [...gone, ...fresh].some((x) => x.state === 'configured')) { out.unknown.push(place); continue; }
    out.removedEdges.push(...gone.map(edgeText)); out.addedEdges.push(...fresh.map(edgeText));
  }
  for (const list of [out.addedEdges, out.removedEdges]) list.sort();
  out.unknown = [...new Set(out.unknown)].sort(); out.complete = out.unknown.length === 0 && before.complete && after.complete;
  return out;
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
      const edge = inventory.edges.find((e) => e.from === worker && e.type === 'binds' && e.label === b.name);
      if (!edge) return inventory.conflicts.some((c) => c.node === worker && c.code === 'DANGLING_REFERENCE' && c.detail.startsWith(`binds ${b.name} `)) ? 'resource_differs' : 'resource_unproven';
      if (edge.to === null || edge.state !== 'resolved') return 'resource_unproven';
      const node = inventory.nodes.find((n) => n.id === edge.to);
      if (node?.kind !== kind || node.name !== name) return 'resource_differs';
      // A Wrangler file without a jurisdiction means the default one, so a bucket of that name elsewhere is another bucket.
      return edge.to === nodeIdOf({ target: b.target, kind, name, ...(jurisdiction === undefined ? {} : { jurisdiction }) }) ? 'matches' : 'resource_differs';
    })();
    return { worker, name: b.name, state };
  });
  const extra = [...actual.values()].filter((b) => workers.has(b.worker) && !seen.has(key(b.worker, b.name))).map((b) => ({ worker: b.worker, name: b.name, state: 'unexpected' as const }));
  return [...wanted, ...extra].sort((a, b) => (key(a.worker, a.name) < key(b.worker, b.name) ? -1 : 1));
}
