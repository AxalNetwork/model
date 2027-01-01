import { AxalError, digestOf } from '../contracts.ts';
import type { JsonValue } from '../architecture/types.ts';
import { placeOf } from './coverage.ts';
import type { Inventory, InventoryEdge, InventoryNode } from './inventory.ts';
import { HIDES, sameAccount, scopeCheck, type InventoryScope, type ScopeDoubt } from './scope.ts';

export type NodeChange = { node: string; fields: { field: string; before: JsonValue; after: JsonValue }[] };
export type InventoryDifference = {
  project: string; before: { digest: string; finishedAt: string }; after: { digest: string; finishedAt: string };
  added: string[]; /** Listed before and not listed now. One read never proves that a resource is gone, see `assessChanges`. */ removed: string[]; changed: NodeChange[];
  addedEdges: string[]; removedEdges: string[];
  /** Present in one inventory, while the other did not read that list or was asked something else. Nothing is known about a change. */
  unknown: string[];
  /** Resources and references of the first inventory that the second session may not see, by kind. Only their number. */
  hidden: Record<string, number>;
  /** Every difference is known. */
  complete: boolean;
};
const edgeId = (e: InventoryEdge): string => `${e.from} ${e.type} ${e.label}`;
const edgeText = (e: InventoryEdge): string => `${edgeId(e)} ${e.to ?? (e.state === 'outside' ? 'outside' : '?')}`;
const byText = <T>(list: readonly T[], text: (x: T) => string): T[] => list.map((x) => [text(x), x] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, x]) => x);
/** The provider gives lists in any order, so a list is compared as a set. */
const settled = (v: JsonValue | undefined): JsonValue => (Array.isArray(v) ? byText(v, (x) => digestOf(x)) : v ?? null);
const place = (n: InventoryNode): string => (n.kind === 'r2' ? placeOf(n) : 'default');

const HIDE_GAPS = new Set(['AUTHORITY_ENDED', 'PROVIDER_AUTH', 'CREDENTIAL_SCOPE', 'CREDENTIAL_UNAVAILABLE', 'NOT_ENTITLED', 'NOT_AVAILABLE']);
export type Side = {
  inventory: Inventory;
  nodes: ReadonlyMap<string, InventoryNode>;
  scopes: ReadonlyMap<string, InventoryScope>;
  read: ReadonlySet<string>;
  denied: ReadonlySet<string>;
  stopped: ReadonlySet<string>;
  ambiguous: ReadonlySet<string>;
};
export function sideOf(inventory: Inventory): Side {
  const nodes = new Map(inventory.nodes.map((n) => [n.id, n]));
  const denied = inventory.gaps.filter((g) => HIDE_GAPS.has(g.code));
  return {
    inventory, nodes, scopes: new Map(inventory.scopes.map((s) => [s.target, s])), read: new Set(inventory.sources.map((s) => s.id)),
    denied: new Set(denied.map((g) => `${g.target}/${g.operation}${g.about === null ? '' : `/${g.about}`}`)),
    stopped: new Set(denied.filter((g) => g.code === 'AUTHORITY_ENDED').map((g) => g.target)),
    ambiguous: new Set(inventory.conflicts.flatMap((c) => c.code === 'DUPLICATE' ? [nodes.get(c.node)?.source ?? ''] : [])),
  };
}

/** Refuses two inventories that nobody may compare. An inventory in which nothing was read has no times. */
export function assertComparable(before: Inventory, after: Inventory): void {
  if (before.project !== after.project || before.schemaVersion !== after.schemaVersion || before.registryDigest !== after.registryDigest) throw new AxalError('INVENTORIES_NOT_COMPARABLE', 'the inventories are of another project or were read with another contract');
  if (before.finishedAt !== '' && after.startedAt !== '' && before.finishedAt > after.startedAt) throw new AxalError('INVENTORIES_OUT_OF_ORDER', 'the first inventory has to end before the second one starts');
}
/** Why a node that one side has is not in the other one, as far as the reads and their scopes can say. Empty: that side read the whole list, and the node was not on it. */
export type Absence = (ScopeDoubt | 'LIST_NOT_READ' | 'AMBIGUOUS_LIST')[];
export function absences(seen: Side, other: Side, requireAccountBinding = false): (n: InventoryNode) => Absence {
  const scope = scopeCheck(seen.inventory.scopes, other.inventory.scopes, requireAccountBinding);
  return (n) => [...new Set<Absence[number]>([
    ...scope(n, place(n)),
    ...(other.denied.has(n.source) || other.stopped.has(n.target) ? ['NOT_GRANTED' as const] : []),
    ...(other.read.has(n.source) ? [] : ['LIST_NOT_READ' as const]),
    ...(seen.ambiguous.has(n.source) || other.ambiguous.has(n.source) ? ['AMBIGUOUS_LIST' as const] : []),
  ])];
}

/** Old edge labels can disclose settings even when the node itself is still visible. */
export function referenceHidden(e: InventoryEdge, hidden: ReadonlySet<string>, latest: Side, earlier: readonly Side[], requireAccountBinding = false): boolean {
  if (hidden.has(e.from) || (e.to !== null && hidden.has(e.to))) return true;
  const target = e.from.slice(0, e.from.indexOf('/'));
  const current = latest.scopes.get(target);
  if (!current || latest.denied.has(e.source) || latest.stopped.has(target)) return true;
  return earlier.some((s) => {
    const previous = s.scopes.get(target);
    if (!previous || previous.environment !== current.environment || s.denied.has(e.source) || s.stopped.has(target)) return true;
    const identity = sameAccount(previous, current);
    return identity === false || (requireAccountBinding && identity !== true);
  });
}

export type EdgeChanges = { added: InventoryEdge[]; removed: InventoryEdge[]; /** Places, not edges. */ unknown: { place: string; edges: InventoryEdge[] }[] };
/** Two routes of one zone can have one label, so an edge is compared with all edges of its place. Each edge is looked at once. */
export function edgeChanges(before: Side, after: Side): EdgeChanges {
  const places = new Map<string, [InventoryEdge[], InventoryEdge[]]>();
  for (const [i, side] of [before, after].entries()) for (const e of side.inventory.edges) { const id = edgeId(e); const at = places.get(id) ?? [[], []]; at[i as 0 | 1].push(e); places.set(id, at); }
  const out: EdgeChanges = { added: [], removed: [], unknown: [] };
  for (const [id, [p, q]] of places) {
    const [old, now] = [p, q].map((list) => new Set(list.map(edgeText))) as [Set<string>, Set<string>];
    const gone = p.filter((x) => !now.has(edgeText(x))); const fresh = q.filter((x) => !old.has(edgeText(x)));
    if (gone.length + fresh.length === 0) continue;
    const source = (p[0] ?? q[0] as InventoryEdge).source;
    // Not read on one side, or the name is the same and only one side could resolve it.
    if (!before.read.has(source) || !after.read.has(source) || [...gone, ...fresh].some((x) => x.state === 'configured')) out.unknown.push({ place: id, edges: [...p, ...q] }); else { out.removed.push(...gone); out.added.push(...fresh); }
  }
  return { added: byText(out.added, edgeText), removed: byText(out.removed, edgeText), unknown: byText(out.unknown, (u) => u.place) };
}
/** The fields that differ, and whether one side did not read some of them. */
export function fieldChanges(x: InventoryNode, y: InventoryNode): { fields: NodeChange['fields']; partly: boolean } {
  // The list of Workers and the settings both name some fields. Without the settings, an older value of the list would look like a change.
  if ('bindings' in x.attributes !== 'bindings' in y.attributes) return { fields: [], partly: true };
  const flat = (n: InventoryNode): Record<string, JsonValue> => ({ ...n.attributes, providerId: n.providerId, changedOn: n.changedOn });
  const [p, q] = [flat(x), flat(y)];
  const fields = [...new Set([...Object.keys(p), ...Object.keys(q)])].sort().filter((f) => p[f] !== q[f] && digestOf(settled(p[f])) !== digestOf(settled(q[f])));
  // A field that one side never read is no change of the resource.
  const known = fields.filter((f) => f in p && f in q);
  return { fields: known.map((field) => ({ field, before: p[field] ?? null, after: q[field] ?? null })), partly: known.length < fields.length };
}

/** What changed between two reads of one project. It says what is different, and not who changed it or why. */
export function compareInventories(before: Inventory, after: Inventory): InventoryDifference {
  assertComparable(before, after);
  const [a, b] = [sideOf(before), sideOf(after)]; const [gone, fresh] = [absences(a, b), absences(b, a)];
  const out: InventoryDifference = { project: before.project, before: { digest: before.contentDigest, finishedAt: before.finishedAt }, after: { digest: after.contentDigest, finishedAt: after.finishedAt }, added: [], removed: [], changed: [], addedEdges: [], removedEdges: [], unknown: [], hidden: {}, complete: false };
  const hidden = new Set<string>(); const hide = (kind: string): void => { out.hidden[kind] = (out.hidden[kind] ?? 0) + 1; };
  for (const id of [...new Set([...a.nodes.keys(), ...b.nodes.keys()])].sort()) {
    const [x, y] = [a.nodes.get(id), b.nodes.get(id)];
    if (!x) { (fresh(y as InventoryNode).some((d) => d !== 'ACCOUNT_NOT_PROVEN') ? out.unknown : out.added).push(id); continue; }
    const doubts = gone(x);
    if (!y) { if (doubts.some((d) => HIDES.has(d))) { hidden.add(id); hide(x.kind); } else (doubts.some((d) => d !== 'ACCOUNT_NOT_PROVEN') ? out.unknown : out.removed).push(id); continue; }
    if (doubts.some((d) => HIDES.has(d)) || doubts.includes('ENVIRONMENT_CHANGED') || doubts.includes('AMBIGUOUS_LIST')) { out.unknown.push(id); continue; }
    const { fields, partly } = fieldChanges(x, y);
    if (fields.length) out.changed.push({ node: id, fields });
    if (partly) out.unknown.push(id);
  }
  const edges = edgeChanges(a, b); const secret = (e: InventoryEdge): boolean => referenceHidden(e, hidden, b, [a]);
  for (const [list, to] of [[edges.added, out.addedEdges], [edges.removed, out.removedEdges]] as const) for (const e of list) if (secret(e)) hide('reference'); else to.push(edgeText(e));
  for (const u of edges.unknown) if (u.edges.some(secret)) hide('reference'); else out.unknown.push(u.place);
  out.unknown = [...new Set(out.unknown)].sort(); out.complete = out.unknown.length === 0 && Object.keys(out.hidden).length === 0 && before.complete && after.complete;
  return out;
}
