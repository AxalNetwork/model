import { AxalError, digestOf, isUtc, parseUtc, type Clock } from '../contracts.ts';
import type { Environment } from '../architecture/types.ts';
import { absences, assertComparable, edgeChanges, fieldChanges, referenceHidden, sideOf, type Absence, type NodeChange, type Side } from './compare.ts';
import { bindingsOf, UNSUPPORTED_PRODUCTS } from './coverage.ts';
import type { Inventory, InventoryEdge, InventoryNode, NodeKind } from './inventory.ts';
import { HIDES, intactScope, LIST_OF, sameAccount } from './scope.ts';

export type ChangeClass =
  | 'added' | 'changed'
  | 'removal_candidate' // one complete read did not list it
  | 'confirmed_missing' // two complete, fresh and comparable reads did not list it
  | 'coverage_lost' // this session cannot see it now. Nothing is known about it
  | 'conflicting' // the reads contradict each other or themselves
  | 'unknown';
export type ChangeReason =
  | Absence[number]
  | 'RENAMED' | 'REPLACED' // the same provider id under another name, and the same name with another provider id
  | 'NOT_ASKED_BEFORE' // the earlier read could not have found it
  | 'FIELDS_NOT_READ'
  // Why a removal is not confirmed.
  | 'NO_SECOND_READ' | 'SECOND_READ_TOO_SOON' | 'READ_INCOMPLETE' | 'READ_STALE' | 'CHANGED_DURING_READ' | 'SECOND_READ_COULD_NOT_LOOK'
  // Why the evidence contradicts itself.
  | 'STILL_REFERENCED' | 'CAME_BACK' | 'ONLY_IN_ONE_READ' | 'LISTED_TWICE';
export type Change = {
  class: ChangeClass; target: string; kind: NodeKind; /** Null when the session may not see it now. */ node: string | null; /** More than one only when names are left out. */ count: number;
  reasons: ChangeReason[]; confidence: 'high' | 'low'; fields: NodeChange['fields']; /** The earlier name of a renamed resource. */ previous: string | null;
  /** Digests of the lists that the answer comes from. They hold no name. */
  evidence: { before: string | null; after: string | null; second: string | null };
  /** What a person or an agent may read next. It never changes anything. */
  next: { do: 'read_again' | 'ask_for_access' | 'look_at_both_reads'; operation: string } | null;
};
export type ReferenceChange = { change: 'added' | 'removed' | 'unknown'; /** `configured` is only named in the settings, and nobody proved that it exists. */ state: InventoryEdge['state']; from: string; type: InventoryEdge['type']; label: string; to: string | null };
/** Two reads of the same state have one digest, so the times are part of the report. */
export type ReadOf = { digest: string; startedAt: string; finishedAt: string };
export type ChangeReport = {
  schemaVersion: 'axal.cloudflare.inventory-changes/1'; project: string; before: ReadOf; after: ReadOf; second: ReadOf | null;
  /** How much the approved inputs support comparing. */
  status: 'complete' | 'partial' | 'incomparable';
  /** Visible resources whose comparable fields agree. */
  unchanged: number;
  changes: Change[]; /** Resolved references and those that are only configured, kept apart by `state`. */ references: ReferenceChange[]; hiddenReferences: number;
  /** Bindings of products that no operation reads. Whether their resources exist is never known. */
  unsupported: { product: string; bindings: number }[];
  counts: Record<ChangeClass, number>; /** Equal for equal evidence, whatever the order of the lists was. */ digest: string;
};
export type ChangeRules = { clock: Clock; /** A second, later read of the same scope. Without it nothing is confirmed. */ second?: Inventory; /** Default one hour. */ maxAgeMs?: number; /** Shortest time between the two reads. Default one minute. */ minGapMs?: number };

const readOf = (i: Inventory): ReadOf => ({ digest: i.contentDigest, startedAt: i.startedAt, finishedAt: i.finishedAt });
/** A report that somebody stored and changed is no evidence. */
function assertInventory(i: Inventory, clock: Clock): void {
  const invalid = (text: string): never => { throw new AxalError('INVENTORY_INVALID', text); };
  const sort = <T>(list: readonly T[], key: (x: T) => string): T[] => [...list].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  if (new Set(i.nodes.map((n) => n.id)).size !== i.nodes.length) invalid('a resource is in the inventory twice');
  if (new Set(i.scopes.map((s) => s.target)).size !== i.scopes.length || !i.scopes.every(intactScope)) invalid('the scope of the inventory was changed');
  if (i.complete !== (i.gaps.length === 0)) invalid('the inventory says that it is complete, and has gaps');
  const content = {
    nodes: sort(i.nodes, (n) => n.id), edges: sort(i.edges, (e) => `${e.from} ${e.type} ${e.label} ${e.to ?? ''}`), gaps: sort(i.gaps, (g) => `${g.target} ${g.operation} ${g.about ?? ''}`),
    conflicts: sort(i.conflicts, (c) => `${c.node} ${c.code} ${c.detail}`), coverageGaps: sort(i.coverageGaps, (c) => `${c.target} ${c.code} ${c.about} ${c.detail}`),
  };
  if (digestOf(content) !== i.contentDigest) invalid('the inventory does not match its digest');
  const ids = new Set<string>();
  const receipts = new Set<string>();
  const targets = new Set(i.scopes.map((s) => s.target));
  if (i.sources.length === 0) {
    if (i.startedAt !== '' || i.finishedAt !== '') invalid('an unread inventory has an observation window');
    return;
  }
  if (!isUtc(i.startedAt) || !isUtc(i.finishedAt) || i.finishedAt < i.startedAt || parseUtc(i.finishedAt) > clock.nowMs()) invalid('the observation window is invalid');
  for (const s of i.sources) {
    const start = s.startedAt ?? s.observedAt;
    const id = `${s.target}/${s.operation}${s.about === null ? '' : `/${s.about}`}`;
    if (!targets.has(s.target) || s.id !== id || ids.has(id) || !isUtc(start) || !isUtc(s.observedAt) ||
      start < i.startedAt || s.observedAt < start || s.observedAt > i.finishedAt || !s.receipts.length) invalid('a source has invalid evidence');
    for (const receipt of s.receipts) {
      if (!receipt || receipts.has(receipt)) invalid('an inventory repeats a receipt');
      receipts.add(receipt);
    }
    ids.add(id);
  }
}
/** Targets in which something changed while they were read. Their lists can be of different moments. */
function movedDuringRead(i: Inventory): Set<string> {
  const begin = new Map<string, number>(); for (const s of i.sources) begin.set(s.target, Math.min(begin.get(s.target) ?? Infinity, parseUtc(s.startedAt ?? s.observedAt)));
  const later = (target: string, at: unknown): boolean => { const time = typeof at === 'string' ? Date.parse(at) : NaN; return time >= (begin.get(target) ?? Infinity); };
  return new Set(i.nodes.filter((n) => later(n.target, n.changedOn) || later(n.target, (n.attributes['deployment'] as { createdOn?: unknown } | null | undefined)?.createdOn)).map((n) => n.target));
}
/** Nodes that something still names, although their own list does not have them. The later read has only the place of the reference, so the earlier one says where it led. */
function stillNamed(before: Side, later: Side): Set<string> {
  const at = (from: string, type: string, label: string, kind: string): string => `${from} ${type} ${label} ${kind}`;
  const open = new Set([
    ...later.inventory.edges.filter((e) => e.state === 'configured' && e.to === null).map((e) => at(e.from, e.type, e.label, e.kind)),
    ...later.inventory.conflicts.filter((c) => c.code === 'DANGLING_REFERENCE').map((c) => `${c.node} ${c.detail.replace(/ names a (\w+) that the provider does not list$/, ' $1')}`),
  ]);
  return new Set(before.inventory.edges.flatMap((e) => (e.to !== null && open.has(at(e.from, e.type, e.label, e.kind)) ? [e.to] : [])));
}

/**
 * What the difference between two inventories means. A resource that is absent is never called gone because of one read,
 * a missing permission, a failed page, an old snapshot or another scope. It is pure: the same evidence gives the same report.
 */
export function assessChanges(before: Inventory, after: Inventory, rules: ChangeRules): ChangeReport {
  const { clock, second, maxAgeMs = 3_600_000, minGapMs = 60_000 } = rules; const reads = [before, after, ...(second ? [second] : [])];
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0 || !Number.isSafeInteger(minGapMs) || minGapMs < 1) throw new AxalError('INVENTORY_INVALID', 'the observation age or confirmation interval is invalid');
  for (const i of reads) assertInventory(i, clock);
  assertComparable(before, after); if (second) { assertComparable(before, second); assertComparable(after, second); }
  const receipts = reads.flatMap((i) => [...new Set(i.sources.flatMap((s) => s.receipts))]);
  if (new Set(receipts).size !== receipts.length) throw new AxalError('INVENTORIES_NOT_INDEPENDENT', 'two of the inventories share a read');

  const [a, b] = [sideOf(before), sideOf(after)]; const c = second ? sideOf(second) : null;
  const inAfter = absences(a, b, true); const inBefore = absences(b, a, true);
  const inSecond = c ? absences(a, c, true) : null; const backInSecond = c ? absences(b, c, true) : null;
  const sources = [a, b, c].map((s) => new Map((s?.inventory.sources ?? []).map((x) => [x.id, x]))); const evidence = (n: InventoryNode): Change['evidence'] => { const [p, q, r] = sources.map((m) => { const s = m.get(n.source); return s ? digestOf([s.id, s.itemsDigest, s.observedAt]) : null; }); return { before: p ?? null, after: q ?? null, second: r ?? null }; };
  const old = (index: number, n: InventoryNode): boolean => {
    const source = sources[index]?.get(n.source);
    return source !== undefined && clock.nowMs() - parseUtc(source.startedAt ?? source.observedAt) > maxAgeMs;
  };
  const moved = [b, c].map((s) => (s ? movedDuringRead(s.inventory) : new Set<string>())); const incomplete = [a, b, c].map((s) => new Set((s?.inventory.gaps ?? []).map((g) => g.target)));
  const named = [b, c].map((s) => (s ? stillNamed(a, s) : new Set<string>())); const twice = new Set([b, ...(c ? [c] : [])].flatMap((s) => s.inventory.conflicts.filter((x) => x.code === 'DUPLICATE').map((x) => x.node)));
  const latest = c ?? b;
  const laterScopes = reads.slice(1).map((i) => new Map(i.scopes.map((s) => [s.target, s])));
  const shared = a.inventory.scopes.filter((s) => laterScopes.every((scopes) => {
    const other = scopes.get(s.target);
    return other && s.environment === other.environment && sameAccount(s, other) === true;
  }));
  const sameScope = shared.length === a.inventory.scopes.length && laterScopes.every((scopes) =>
    scopes.size === shared.length && shared.every((s) => scopes.get(s.target)?.fingerprint === s.fingerprint));
  let unchanged = 0;
  const concealed = (doubts: Absence): boolean => doubts.some((d) => HIDES.has(d) || d === 'ACCOUNT_NOT_PROVEN');
  const soon = second !== undefined && second.startedAt !== '' && after.finishedAt !== '' && parseUtc(second.startedAt) - parseUtc(after.finishedAt) < minGapMs;

  const changes: Change[] = []; const lost = new Map<string, Change>(); const hidden = new Set<string>();
  const say = (n: InventoryNode, kind: ChangeClass, reasons: ChangeReason[], more: Partial<Change> = {}): void => {
    const next: Change['next'] = kind === 'coverage_lost' ? { do: 'ask_for_access', operation: LIST_OF[n.kind] } : kind === 'conflicting' ? { do: 'look_at_both_reads', operation: LIST_OF[n.kind] } : kind === 'removal_candidate' || kind === 'unknown' ? { do: 'read_again', operation: LIST_OF[n.kind] } : null;
    changes.push({ class: kind, target: n.target, kind: n.kind, node: n.id, count: 1, reasons: [...new Set(reasons)].sort(), confidence: ['added', 'changed', 'confirmed_missing'].includes(kind) && reasons.every((r) => r === 'RENAMED' || r === 'REPLACED') ? 'high' : 'low', fields: [], previous: null, evidence: evidence(n), next, ...more });
  };
  /** Only a number leaves the report. The reasons say which right or profile is missing. */
  const hide = (n: InventoryNode, reasons: ChangeReason[]): void => {
    hidden.add(n.id); const key = [n.target, n.kind, ...reasons].join(' '); const known = lost.get(key);
    if (known) known.count += 1; else lost.set(key, { class: 'coverage_lost', target: n.target, kind: n.kind, node: null, count: 1, reasons: [...reasons].sort(), confidence: 'low', fields: [], previous: null, evidence: { before: null, after: null, second: null }, next: { do: 'ask_for_access', operation: LIST_OF[n.kind] } });
  };
  // The same provider id under another name is one resource with a new name.
  const fresh = new Map([...b.nodes.values()].filter((n) => n.providerId !== null && !a.nodes.has(n.id)).map((n) => [`${n.target} ${n.kind} ${n.providerId}`, n])); const renamed = new Set<string>();
  for (const x of a.nodes.values()) {
    const y = b.nodes.get(x.id); const doubts = inAfter(x);
    const later = backInSecond?.(y ?? x) ?? [];
    if ((c && concealed(later)) || b.stopped.has(x.target) || (!y && concealed(doubts))) { hide(x, c && concealed(later) ? later : doubts); continue; }
    if (!y) {
      const now = x.providerId === null ? undefined : fresh.get(`${x.target} ${x.kind} ${x.providerId}`);
      if (now && doubts.length === 0 && !concealed(backInSecond?.(now) ?? [])) { renamed.add(now.id); say(now, 'changed', ['RENAMED'], { previous: x.id, fields: fieldChanges(x, now).fields }); continue; }
      if (doubts.includes('LIST_NOT_READ')) { say(x, 'coverage_lost', doubts, { next: { do: 'read_again', operation: LIST_OF[x.kind] } }); continue; }
      if (doubts.includes('ENVIRONMENT_CHANGED')) { say(x, 'unknown', doubts); continue; }
      if (doubts.includes('AMBIGUOUS_LIST') || inSecond?.(x).includes('AMBIGUOUS_LIST')) { say(x, 'conflicting', ['LISTED_TWICE']); continue; }
      if (named[0]?.has(x.id) || named[1]?.has(x.id)) { say(x, 'conflicting', ['STILL_REFERENCED']); continue; }
      if (c?.nodes.has(x.id)) { say(x, 'conflicting', ['CAME_BACK']); continue; }
      const open: ChangeReason[] = [
        ...doubts, ...(incomplete[0]?.has(x.target) || incomplete[1]?.has(x.target) ? ['READ_INCOMPLETE' as const] : []), ...(old(1, x) || old(2, x) ? ['READ_STALE' as const] : []), ...(moved[0]?.has(x.target) ? ['CHANGED_DURING_READ' as const] : []),
        ...(!c || !inSecond ? ['NO_SECOND_READ' as const] : [
          ...(inSecond(x).length ? ['SECOND_READ_COULD_NOT_LOOK' as const] : []), ...(incomplete[2]?.has(x.target) ? ['READ_INCOMPLETE' as const] : []), ...(moved[1]?.has(x.target) ? ['CHANGED_DURING_READ' as const] : []), ...(soon ? ['SECOND_READ_TOO_SOON' as const] : []),
        ]),
      ];
      say(x, open.length ? 'removal_candidate' : 'confirmed_missing', open); continue;
    }
    if (twice.has(x.id) || doubts.includes('AMBIGUOUS_LIST')) { say(y, 'conflicting', ['LISTED_TWICE']); continue; }
    if (concealed(doubts) || doubts.includes('ENVIRONMENT_CHANGED') || doubts.includes('SCOPE_CHANGED')) { say(y, 'unknown', doubts); continue; }
    const { fields, partly } = fieldChanges(x, y); const replaced = x.providerId !== null && y.providerId !== null && x.providerId !== y.providerId;
    if (fields.length) say(y, 'changed', [...(replaced ? ['REPLACED' as const] : []), ...(partly ? ['FIELDS_NOT_READ' as const] : [])], { fields }); else if (partly) say(y, 'unknown', ['FIELDS_NOT_READ']); else unchanged += 1;
  }
  for (const y of b.nodes.values()) {
    if (a.nodes.has(y.id) || renamed.has(y.id)) continue;
    const later = backInSecond?.(y) ?? [];
    if ((c && concealed(later)) || b.stopped.has(y.target)) { hide(y, later.length ? later : ['NOT_GRANTED']); continue; }
    const doubts = inBefore(y);
    if (twice.has(y.id)) say(y, 'conflicting', ['LISTED_TWICE']);
    else if (c && !c.nodes.has(y.id) && backInSecond?.(y).length === 0) say(y, 'conflicting', ['ONLY_IN_ONE_READ']);
    else if (doubts.length) say(y, 'unknown', ['NOT_ASKED_BEFORE', ...doubts]); else say(y, 'added', []);
  }

  const edges = edgeChanges(a, b); let hiddenReferences = 0; const references: ReferenceChange[] = [];
  const earlier = c ? [a, b] : [a];
  const secret = (e: InventoryEdge): boolean => referenceHidden(e, hidden, latest, earlier, true);
  const show = (change: ReferenceChange['change'], list: readonly InventoryEdge[]): void => { for (const { state, from, type, label, to } of list) references.push({ change, state, from, type, label, to }); };
  for (const [change, list] of [['added', edges.added], ['removed', edges.removed]] as const) for (const e of list) if (secret(e)) hiddenReferences += 1; else show(change, [e]);
  for (const u of edges.unknown) if (u.edges.some(secret)) hiddenReferences += 1; else show('unknown', u.edges);

  changes.push(...lost.values());
  const text = (x: Change): string => `${x.target} ${x.kind} ${x.node ?? '~'} ${x.class} ${x.reasons.join()}`; const line = (r: ReferenceChange): string => `${r.from} ${r.type} ${r.label} ${r.to ?? ''} ${r.change} ${r.state}`;
  const sorted = <T>(list: T[], key: (x: T) => string): T[] => list.map((x) => [key(x), x] as const).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0)).map(([, x]) => x);
  const counts: ChangeReport['counts'] = { added: 0, changed: 0, removal_candidate: 0, confirmed_missing: 0, coverage_lost: 0, conflicting: 0, unknown: 0 }; for (const x of changes) counts[x.class] += x.count;
  const bindings = bindingsOf(after.nodes.filter((n) => !hidden.has(n.id))); const unsupported = Object.entries(UNSUPPORTED_PRODUCTS).map(([product, types]) => ({ product, bindings: bindings.filter((x) => types.includes(x.type)).length })).filter((x) => x.bindings > 0);
  const status: ChangeReport['status'] = shared.length === 0 ? 'incomparable'
    : reads.some((i) => !i.complete) || !sameScope ||
      changes.some((change) => change.confidence === 'low') || hiddenReferences > 0 || references.some((r) => r.change === 'unknown') ? 'partial' : 'complete';
  const body = { schemaVersion: 'axal.cloudflare.inventory-changes/1' as const, status, unchanged, project: before.project, before: readOf(before), after: readOf(after), second: second ? readOf(second) : null, changes: sorted(changes, text), references: sorted(references, line), hiddenReferences, unsupported, counts };
  return { ...body, digest: digestOf(body) };
}

/** One change for somebody who only knows observations, such as `surroundings` in the automation module. It holds no provider id and no field. */
export type ChangeRecord = { account: string; resource: string; /** Two environments can use one name, so a record without it could explain an incident of the other one. */ environment: Environment; what: 'added' | 'changed' | 'missing' | 'unproven'; notBefore: string; notAfter: string; evidence: string };
/**
 * Turns a report into portable records. `aliasOf` maps a node to the account, the name and the environment that observations use. What it does not
 * know, and what the session may not see, is only counted. The time of a change is never known: it lies between two reads.
 */
export function changeRecords(report: ChangeReport, aliasOf: (node: string) => { account: string; resource: string; environment: Environment } | null): { from: string; to: string; changes: ChangeRecord[]; unnamed: number } {
  const { digest, ...body } = report; if (digestOf(body) !== digest) throw new AxalError('REPORT_INVALID', 'the report does not match its digest');
  const { before, after } = report;
  const what: Record<ChangeClass, ChangeRecord['what']> = { added: 'added', changed: 'changed', confirmed_missing: 'missing', removal_candidate: 'unproven', coverage_lost: 'unproven', conflicting: 'unproven', unknown: 'unproven' };
  const changes: ChangeRecord[] = []; let unnamed = 0;
  for (const c of report.changes) { const alias = c.node === null ? null : aliasOf(c.node); if (alias) changes.push({ account: alias.account, resource: alias.resource, environment: alias.environment, what: what[c.class], notBefore: before.startedAt, notAfter: after.finishedAt, evidence: digestOf([report.digest, c]) }); else unnamed += c.count; }
  // A change during the first read can already be in it, so what the pair sees begins when that read ended.
  return { from: before.finishedAt, to: after.startedAt, changes, unnamed };
}
