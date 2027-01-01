import { AxalError, digestOf, parseUtc, type Clock } from '../contracts.ts';
import { JURISDICTIONS, type Connector, type Environment, type ErrorCode, type Item, type JsonValue, type ResourceKind } from '../architecture/types.ts';
import { OUTSIDE } from '../security/profile.ts';
import { coverageRows, placeOf, type KindCoverage } from './coverage.ts';
import { scopeOf, type InventoryScope } from './scope.ts';

export type NodeKind = ResourceKind | 'account' | 'dns_record';
export type InventoryNode = { id: string; kind: NodeKind; target: string; environment: Environment; name: string; providerId: string | null; changedOn: string | null; attributes: Item; source: string };
export type EdgeType = 'binds' | 'routes_to' | 'serves' | 'consumed_by' | 'dead_letters_to' | 'implemented_by' | 'tails' | 'contains';
/**
 * `resolved`: `to` was read. `outside`: the resource belongs to another project. `configured`: the
 * settings name something that was not proven, because a list could not be read or because a bucket
 * could be in several jurisdictions. `to` is then null, or the only candidate.
 */
export type InventoryEdge = { from: string; to: string | null; /** Kind of the resource that `to` names, also when `to` is null. */ kind: NodeKind; type: EdgeType; label: string; source: string; state: 'resolved' | 'configured' | 'outside' };
/** One operation that was read completely, with the audit receipt of every page. */
export type InventorySource = { id: string; operation: string; target: string; about: string | null; /** Time of the first page, if recorded. */ startedAt?: string; observedAt: string; receipts: string[]; itemsDigest: string; /** How many items the whole list had. */ items: number; coverage: 'listed' | 'account' };
export type Gap = { operation: string; target: string; about: string | null; code: ErrorCode | 'NOT_DISCOVERED' };
/**
 * What this inventory does not cover, although nothing failed. A jurisdiction that the project may not
 * ask for was not probed, so whether it holds buckets is unknown. A binding of a product without an
 * operation shows that something is used, and not what.
 */
export type CoverageGap = { target: string; code: 'JURISDICTION_NOT_AUTHORIZED' | 'BINDING_UNSUPPORTED'; about: string; detail: string };
export type Conflict = { code: 'MISSING_FROM_PROVIDER' | 'DANGLING_REFERENCE' | 'DUPLICATE'; node: string; detail: string };
export type Inventory = {
  schemaVersion: '1.4.0'; kind: 'CloudflareInventory'; project: string; registryDigest: string; startedAt: string; finishedAt: string;
  nodes: InventoryNode[]; edges: InventoryEdge[]; sources: InventorySource[]; gaps: Gap[]; conflicts: Conflict[]; coverageGaps: CoverageGap[]; flags: string[];
  /** What each target was allowed to be asked. */
  scopes: InventoryScope[];
  /** One row for every kind of resource that this package knows, also for those it cannot read. */
  coverage: KindCoverage[];
  /** No gap: every authorized read was finished. See `coverageGaps` for what was never asked. It does not mean that nothing changed between the first and the last read: Cloudflare offers no snapshot over products. */
  complete: boolean;
  /** Covers nodes, edges, gaps, coverage gaps and conflicts, but no time and no receipt. Two reads of the same state are equal. */
  contentDigest: string;
};

const LISTS: readonly { operation: string; kind: NodeKind; id?: string }[] = [
  { operation: 'account.get', kind: 'account' }, { operation: 'zones.list', kind: 'zone', id: 'id' }, { operation: 'workers.list', kind: 'worker', id: 'id' }, { operation: 'd1.list', kind: 'd1', id: 'id' }, { operation: 'r2.list', kind: 'r2' }, // Read once for each jurisdiction.
 
  { operation: 'kv.list', kind: 'kv', id: 'id' }, { operation: 'queues.list', kind: 'queue', id: 'id' }, { operation: 'durable_objects.list', kind: 'durable_object', id: 'id' }, { operation: 'vectorize.list', kind: 'vectorize' }, { operation: 'ai_gateway.list', kind: 'ai_gateway' },
  { operation: 'workflows.list', kind: 'workflow', id: 'id' }, { operation: 'containers.list', kind: 'container', id: 'id' },
];
/** Bindings and their target kind. The value is a name or an id, whichever the API gives. */
const BINDINGS: Readonly<Record<string, ResourceKind>> = { d1: 'd1', kv: 'kv', r2: 'r2', queue: 'queue', durableObject: 'durable_object', vectorize: 'vectorize', worker: 'worker', workflow: 'workflow' };
/** Bindings that hold no resource of another product, or whose resource is an edge already. Any other type is a coverage gap. */
const COVERED: ReadonlySet<string> = new Set(['d1', 'kv_namespace', 'r2_bucket', 'queue', 'durable_object_namespace', 'vectorize', 'service', 'workflow', 'plain_text', 'json', 'secret_text', 'ratelimit', 'ai', 'assets', 'inherit', 'version_metadata', 'browser', 'images', 'text_blob', 'data_blob', 'wasm_module', 'secret_key']);
/** After these, every further call would fail in the same way. */
const FINAL: ReadonlySet<ErrorCode> = new Set(['AUTHORITY_ENDED', 'CANCELLED', 'RATE_LIMITED', 'INTERNAL']);
const text = (v: JsonValue | undefined): string | null => (typeof v === 'string' ? v : null);
const objects = (v: JsonValue | undefined): Item[] => (Array.isArray(v) ? (v as Item[]) : []);
const order = <T>(list: T[], key: (x: T) => string): T[] => list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

/**
 * Reads everything the project may see and joins it to a graph. It uses the connector like any other
 * client, so it has no more access than the caller. What could not be read becomes a gap, never an
 * empty list.
 */
export async function readInventory(connector: Connector, options: { targets?: readonly string[]; pageSize?: number; /** Also read what each Worker runs now. One more request for each Worker. */ deployments?: boolean; signal?: AbortSignal; /** Stable opaque digests supplied by the trusted host for its target-to-account bindings. */ accountBindings?: Readonly<Record<string, string>> } = {}): Promise<Inventory> {
  const views = connector.targets().filter((t) => !options.targets || options.targets.includes(t.target));
  const environments = new Map(views.map((v) => [v.target, v.environment]));
  const bindings = new Map(views.flatMap(({ target }) => {
    const binding = options.accountBindings && Object.hasOwn(options.accountBindings, target) ? options.accountBindings[target] : undefined;
    if (binding === undefined) return [];
    if (!/^sha256:[0-9a-f]{64}$/.test(binding)) throw new AxalError('INVENTORY_INVALID', 'an account binding must be an opaque digest');
    return [[target, binding] as const];
  }));
  const available = new Map(connector.discover().map((d) => [d.operation.id, d]));
  const nodes = new Map<string, InventoryNode>();
  const edges: InventoryEdge[] = [];
  const sources: InventorySource[] = [];
  const gaps: Gap[] = [];
  const conflicts: Conflict[] = [];
  const coverageGaps: CoverageGap[] = [];
  const flags = new Set<string>();
  const listed = new Set<string>();
  let stopped: ErrorCode | null = null;

  /** All items of one operation, or null with a gap. A part of a list is worth no more than none. */
  async function read(operation: string, target: string, about: string | null, input: Record<string, unknown>): Promise<{ items: Item[]; source: string } | null> {
    const gap = (code: Gap['code']): null => { gaps.push({ operation, target, about, code }); return null; };
    const found = available.get(operation);
    if (!found?.targets.includes(target)) return gap('NOT_DISCOVERED');
    const paged = options.pageSize !== undefined && found.operation.pagination.style !== 'none' ? { pageSize: Math.min(Math.max(options.pageSize, found.operation.pagination.minPerPage), found.operation.pagination.maxPerPage) } : {};
    const items: Item[] = [];
    const receipts: string[] = [];
    const seenItems = new Set<string>();
    const seenCursors = new Set<string>();
    const seenReceipts = new Set<string>();
    let cursor: string | null = null;
    let startedAt: string | null = null;
    let observedAt: string | null = null;
    let coverage: InventorySource['coverage'] | null = null;
    for (;;) {
      if (stopped) return gap(stopped);
      const answer = await connector.invoke(operation, { target, ...input, ...paged, ...(cursor === null ? {} : { cursor }) }, options.signal ? { signal: options.signal } : {});
      if (!answer.ok) { if (FINAL.has(answer.code)) stopped = answer.code; return gap(answer.code); }
      const { data } = answer;
      const next = data.page.nextCursor;
      if (data.operation !== operation || data.target !== target || data.environment !== environments.get(target)) return gap('RESPONSE_SCOPE');
      if (data.page.complete !== (next === null) || (next !== null && (!next || seenCursors.has(next))) ||
        (next !== null && data.items.length === 0) || !answer.receipt || seenReceipts.has(answer.receipt) ||
        (observedAt !== null && data.observedAt < observedAt) || (coverage !== null && coverage !== data.coverage)) return gap('RESPONSE_MALFORMED');
      if (operation === 'r2.list' && data.items.some((item) => item['jurisdiction'] !== (about ?? 'default'))) return gap('RESPONSE_SCOPE');
      // Identical or overlapping pages cannot prove which other rows were seen. Within one page, node duplicates are recorded as conflicts.
      const keys = new Set(data.items.map((item) => text(item['id']) ?? text(item['name']) ?? digestOf(item)));
      if ([...keys].some((key) => seenItems.has(key))) return gap('RESPONSE_MALFORMED');
      for (const key of keys) seenItems.add(key);
      seenReceipts.add(answer.receipt);
      startedAt ??= data.observedAt;
      observedAt = data.observedAt;
      coverage = data.coverage;
      items.push(...data.items); receipts.push(answer.receipt);
      for (const f of data.flags) flags.add(f);
      if (next === null) {
        const id = `${target}/${operation}${about === null ? '' : `/${about}`}`;
        sources.push({ id, operation, target, about, startedAt, observedAt, receipts, itemsDigest: digestOf(items), items: items.length, coverage });
        return { items, source: id };
      }
      seenCursors.add(next);
      cursor = next;
    }
  }
  const nodeId = (target: string, kind: NodeKind, name: string, place = 'default'): string => nodeIdOf({ target, kind, name, jurisdiction: place });
  const byProvider = new Map<string, string | null>();
  const ambiguous = new Set<string>();
  const at = (target: string, kind: NodeKind, value: string, place?: string): string | null => (nodes.has(nodeId(target, kind, value, place)) ? nodeId(target, kind, value, place) : byProvider.get(`${target}/${kind}/${value}`) ?? null);
  const link = (target: string, from: string, value: JsonValue | undefined, kind: ResourceKind, type: EdgeType, label: string, source: string, place?: string): void => {
    const v = text(value);
    if (v === null) return;
    const to = v === OUTSIDE ? null : at(target, kind, v, place);
    // Only a complete list can show that something is missing. Without one, the edge stays and says so.
    if (v !== OUTSIDE && to === null && listed.has(`${target}/${kind}${kind === 'r2' ? `/${place ?? 'default'}` : ''}`)) { conflicts.push({ code: 'DANGLING_REFERENCE', node: from, detail: `${type} ${label} names a ${kind} that the provider does not list` }); return; }
    edges.push({ from, to, kind, type, label, source, state: to !== null ? 'resolved' : v === OUTSIDE ? 'outside' : 'configured' });
  };

  /**
   * A bucket whose settings name no jurisdiction. It is certain only when every jurisdiction was read
   * and one bucket has the name. Until then it is `configured`, with the only candidate or with none.
   */
  const linkBucket = (target: string, from: string, value: JsonValue | undefined, label: string, source: string): void => {
    const v = text(value);
    if (v === null) return;
    const found = v === OUTSIDE ? [] : JURISDICTIONS.map((j) => nodeId(target, 'r2', v, j)).filter((id) => nodes.has(id));
    const all = JURISDICTIONS.every((j) => listed.has(`${target}/r2/${j}`));
    if (v !== OUTSIDE && all && found.length === 0) { conflicts.push({ code: 'DANGLING_REFERENCE', node: from, detail: `binds ${label} names a r2 that the provider does not list` }); return; }
    const only = found.length === 1 ? found[0] ?? null : null;
    edges.push({ from, to: only, kind: 'r2', type: 'binds', label, source, state: v === OUTSIDE ? 'outside' : only !== null && all ? 'resolved' : 'configured' });
  };

  for (const { target, environment, resources, r2 = {} } of views) {
    const add = (kind: NodeKind, name: string, providerId: string | null, item: Item, source: string, place?: string): string => {
      const id = nodeId(target, kind, name, place);
      if (nodes.has(id)) {
        ambiguous.add(source);
        conflicts.push({ code: 'DUPLICATE', node: id, detail: `the provider lists this ${kind} twice` });
        return id;
      }
      const { name: _name, id: _id, modifiedOn, createdOn, ...attributes } = item;
      if (providerId !== null) {
        const key = `${target}/${kind}/${providerId}`;
        if (!byProvider.has(key)) byProvider.set(key, id);
        else {
          const earlier = byProvider.get(key);
          const detail = `the provider lists a ${kind} identity under multiple names`;
          if (earlier) conflicts.push({ code: 'DUPLICATE', node: earlier, detail });
          conflicts.push({ code: 'DUPLICATE', node: id, detail });
          ambiguous.add(source);
          byProvider.set(key, null);
        }
      }
      nodes.set(id, { id, kind, target, environment, name, providerId, changedOn: text(modifiedOn) ?? text(createdOn), attributes, source });
      return id;
    };
    if (resources.r2?.length) for (const j of JURISDICTIONS) if (!(j in r2)) coverageGaps.push({ target, code: 'JURISDICTION_NOT_AUTHORIZED', about: j, detail: 'the profile does not allow this R2 jurisdiction, so it was not asked' });
    // Each jurisdiction has its own list and cursor. The same name in two of them is two buckets.
    for (const [place, scope] of Object.entries(r2)) {
      if (!scope.length) continue;
      const got = await read('r2.list', target, place === 'default' ? null : place, place === 'default' ? {} : { jurisdiction: place });
      if (!got) continue;
      for (const item of got.items) add('r2', String(item['name']), null, item, got.source, place);
      if (ambiguous.has(got.source)) continue;
      listed.add(`${target}/r2/${place}`);
      if (scope !== '*') for (const name of scope) if (at(target, 'r2', name, place) === null) conflicts.push({ code: 'MISSING_FROM_PROVIDER', node: nodeId(target, 'r2', name, place), detail: 'the profile names this r2, but the provider does not list it' });
    }
    for (const l of LISTS) {
      if (l.kind === 'r2') continue;
      const scope = l.kind === 'account' || l.kind === 'dns_record' ? '*' : resources[l.kind];
      if (!scope?.length) continue;
      const got = await read(l.operation, target, null, {});
      if (!got) continue;
      for (const item of got.items) add(l.kind, l.kind === 'account' ? target : String(item['name']), l.id ? text(item[l.id]) : null, item, got.source);
      if (ambiguous.has(got.source)) continue;
      listed.add(`${target}/${l.kind}`);
      if (scope !== '*') for (const name of scope) if (at(target, l.kind, name) === null) conflicts.push({ code: 'MISSING_FROM_PROVIDER', node: nodeId(target, l.kind, name), detail: `the profile names this ${l.kind}, but the provider does not list it` });
    }
    const each = (kind: ResourceKind): InventoryNode[] => [...nodes.values()].filter((n) => n.target === target && n.kind === kind);
    /** The value that the connector expects for a resource: its name, or its id where the profile says `*`. */
    const handle = (n: InventoryNode, as: 'name' | 'id'): string => (as === 'id' && resources[n.kind as ResourceKind] === '*' ? n.providerId ?? n.name : n.name);

    for (const zone of each('zone')) {
      const records = await read('dns.records.list', target, zone.name, { zone: zone.name });
      for (const r of records?.items ?? []) edges.push({ from: zone.id, to: add('dns_record', `${String(r['type'])} ${String(r['name'])} ${String(r['id'])}`, text(r['id']), r, String(records?.source)), kind: 'dns_record', type: 'contains', label: String(r['type']), source: String(records?.source), state: 'resolved' });
      const routes = resources.worker?.length ? await read('workers.routes.list', target, zone.name, { zone: zone.name }) : null;
      for (const r of routes?.items ?? []) link(target, zone.id, r['worker'], 'worker', 'routes_to', String(r['pattern']), String(routes?.source));
    }
    for (const worker of each('worker')) {
      const settings = await read('workers.settings.get', target, worker.name, { worker: worker.name });
      for (const s of settings?.items ?? []) {
        const { bindings, tailConsumers, ...rest } = s;
        worker.attributes = { ...worker.attributes, ...rest, bindings: objects(bindings).map((b) => ({ name: b['name'] ?? null, type: b['type'] ?? null })) };
        for (const b of objects(bindings)) for (const [field, kind] of Object.entries(BINDINGS)) {
          const place = kind === 'r2' ? text(b['jurisdiction']) : null;
          if (kind === 'r2' && place === null) linkBucket(target, worker.id, b[field], String(b['name']), String(settings?.source));
          else link(target, worker.id, b[field], kind, 'binds', String(b['name']), String(settings?.source), place ?? undefined);
        }
        for (const b of objects(bindings)) if (!COVERED.has(String(b['type']))) coverageGaps.push({ target, code: 'BINDING_UNSUPPORTED', about: worker.name, detail: `${String(b['name'])} is of type ${String(b['type'])}, which no operation reads` });
        for (const t of objects(tailConsumers)) link(target, worker.id, t['worker'], 'worker', 'tails', 'tail', String(settings?.source));
      }
      const schedules = await read('workers.schedules.list', target, worker.name, { worker: worker.name });
      if (schedules) worker.attributes = { ...worker.attributes, schedules: schedules.items.map((s) => s['cron'] ?? null) };
      // Newest first. A Worker that was never deployed has an empty list, which is not the same as an unread one.
      const deployments = options.deployments ? await read('workers.deployments.list', target, worker.name, { worker: worker.name, pageSize: 100 }) : null;
      if (deployments) worker.attributes = { ...worker.attributes, deployment: deployments.items[0] ?? null };
    }
    if (resources.worker?.length) {
      const domains = await read('workers.domains.list', target, null, {});
      for (const d of domains?.items ?? []) { const from = text(d['zone']) && at(target, 'zone', String(d['zone'])); if (from) link(target, from, d['worker'], 'worker', 'serves', String(d['hostname']), String(domains?.source)); }
    }
    for (const queue of each('queue')) {
      const consumers = await read('queues.consumers.list', target, queue.name, { queue: handle(queue, 'id') });
      for (const c of consumers?.items ?? []) { link(target, queue.id, c['worker'], 'worker', 'consumed_by', String(c['type']), String(consumers?.source)); link(target, queue.id, c['deadLetterQueue'], 'queue', 'dead_letters_to', 'dead letter queue', String(consumers?.source)); }
    }
    for (const n of each('durable_object')) link(target, n.id, n.attributes['worker'], 'worker', 'implemented_by', String(n.attributes['className']), n.source);
    for (const n of each('workflow')) link(target, n.id, n.attributes['script'], 'worker', 'implemented_by', String(n.attributes['className']), n.source);
    for (const n of each('container')) link(target, n.id, n.attributes['durableObject'], 'durable_object', 'implemented_by', 'container', n.source);
  }

  const content = {
    nodes: order([...nodes.values()], (n) => n.id), edges: order(edges, (e) => `${e.from} ${e.type} ${e.label} ${e.to ?? ''}`),
    gaps: order(gaps, (g) => `${g.target} ${g.operation} ${g.about ?? ''}`), conflicts: order(conflicts, (c) => `${c.node} ${c.code} ${c.detail}`),
    coverageGaps: order(coverageGaps, (c) => `${c.target} ${c.code} ${c.about} ${c.detail}`),
  };
  const first = sources.map((s) => s.startedAt ?? s.observedAt).sort()[0];
  const last = sources.map((s) => s.observedAt).sort().at(-1);
  return {
    schemaVersion: '1.4.0', kind: 'CloudflareInventory', project: connector.project, registryDigest: connector.registryDigest, startedAt: first ?? '', finishedAt: last ?? '',
    ...content, scopes: order(views.map((v) => scopeOf(v, [...available.values()].filter((d) => d.targets.includes(v.target)).map((d) => d.operation.id), options.deployments === true, sources.find((s) => s.target === v.target && s.operation === 'account.get')?.itemsDigest ?? null, bindings.get(v.target))), (s) => s.target), coverage: coverageRows({ views, nodes: content.nodes, sources, gaps: content.gaps, deployments: options.deployments === true }), sources: order(sources, (s) => s.id), flags: [...flags].sort(), complete: content.gaps.length === 0, contentDigest: digestOf(content),
  };
}

/** Reads that are older than allowed. Decide on none of them, and read again. */
export const staleSources = (inventory: Inventory, clock: Clock, maxAgeMs: number): string[] => inventory.sources.filter((s) => clock.nowMs() - parseUtc(s.observedAt) > maxAgeMs).map((s) => s.id);

/** `jurisdiction` counts for R2 only, and is left out of the id where it is the default one. */
export type Intended = { target: string; kind: NodeKind; name: string; jurisdiction?: string };
export const nodeIdOf = ({ target, kind, name, jurisdiction = 'default' }: Intended): string => `${target}/${kind}/${kind === 'r2' && jurisdiction !== 'default' ? `${jurisdiction}:` : ''}${name}`;
/** Compares what somebody intended, for example from a Wrangler file, with what was read. `unavailable` means unknown, not absent. */
export function reconcile(intended: readonly Intended[], inventory: Inventory): Record<'present' | 'missing' | 'unavailable' | 'unexpected', string[]> {
  const nodes = new Map(inventory.nodes.map((n) => [n.id, n]));
  const scopes = new Map(inventory.scopes.map((s) => [s.target, s]));
  const list = (target: string, kind: string, place = 'default'): string => `${target}/${kind}${kind === 'r2' ? `/${place}` : ''}`;
  const ambiguous = new Set(inventory.conflicts.flatMap((c) => c.code === 'DUPLICATE' ? [nodes.get(c.node)?.source] : []));
  const read = new Set(inventory.sources.filter((s) => !ambiguous.has(s.id)).flatMap((s) =>
    s.operation === 'r2.list' ? [list(s.target, 'r2', s.about ?? undefined)] : s.about === null ? [list(s.target, LISTS.find((l) => l.operation === s.operation)?.kind ?? '')] : []));
  const wanted = new Set(intended.map(nodeIdOf));
  const kinds = new Set(intended.map((i) => list(i.target, i.kind, i.jurisdiction)));
  const out: ReturnType<typeof reconcile> = { present: [], missing: [], unavailable: [], unexpected: [] };
  out.present = [...wanted].filter((id) => nodes.has(id)).sort();
  for (const i of intended) {
    const id = nodeIdOf(i);
    if (nodes.has(id)) continue;
    const allowed = i.kind === 'account' ? '*' : scopes.get(i.target)?.resources[i.kind === 'r2' ? `r2/${i.jurisdiction ?? 'default'}` : i.kind];
    const canTell = read.has(list(i.target, i.kind, i.jurisdiction)) && (allowed === '*' || allowed?.includes(i.name));
    out[canTell ? 'missing' : 'unavailable'].push(id);
  }
  out.missing.sort();
  out.unavailable.sort();
  // Silence about a kind or a jurisdiction is not a claim that it is empty.
  out.unexpected = inventory.nodes.filter((n) => kinds.has(list(n.target, n.kind, n.kind === 'r2' ? placeOf(n) : undefined)) && !wanted.has(n.id)).map((n) => n.id).sort();
  return out;
}
