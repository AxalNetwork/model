import { digestOf, parseUtc, type Clock } from '#shared';
import type { Connector, Environment, ErrorCode, Item, JsonValue, ResourceKind } from '../architecture/types.ts';
import { OUTSIDE } from '../security/profile.ts';

export type NodeKind = ResourceKind | 'account' | 'dns_record';
export type InventoryNode = { id: string; kind: NodeKind; target: string; environment: Environment; name: string; providerId: string | null; changedOn: string | null; attributes: Item; source: string };
export type EdgeType = 'binds' | 'routes_to' | 'serves' | 'consumed_by' | 'dead_letters_to' | 'implemented_by' | 'tails' | 'contains';
/**
 * `resolved`: `to` was read. `outside`: the resource belongs to another project, so `to` is null.
 * `configured`: the settings name something that nobody has seen. `to` is then null, or the only
 * candidate. Never count such an edge as proof that the resource exists.
 */
export type InventoryEdge = { from: string; to: string | null; type: EdgeType; label: string; source: string; state: 'resolved' | 'configured' | 'outside' };
/** One operation that was read completely, with the audit receipt of every page. */
export type InventorySource = { id: string; operation: string; target: string; about: string | null; observedAt: string; receipts: string[]; itemsDigest: string; coverage: 'listed' | 'account' };
/** `NOT_AUTHORIZED`: the owner has not allowed this read, so nothing was sent. `UNSUPPORTED_BINDING`: a Worker uses a kind of resource that this graph cannot read. */
export type Gap = { operation: string; target: string; about: string | null; code: ErrorCode | 'NOT_DISCOVERED' | 'NOT_AUTHORIZED' | 'UNSUPPORTED_BINDING' };
export type Conflict = { code: 'MISSING_FROM_PROVIDER' | 'DANGLING_REFERENCE' | 'DUPLICATE'; node: string; detail: string };
export type Inventory = {
  schemaVersion: '1.0.0'; kind: 'CloudflareInventory'; project: string; registryDigest: string; startedAt: string; finishedAt: string;
  nodes: InventoryNode[]; edges: InventoryEdge[]; sources: InventorySource[]; gaps: Gap[]; conflicts: Conflict[]; flags: string[];
  /** No gap. It does not mean that nothing changed between the first and the last read: Cloudflare offers no snapshot over products. */
  complete: boolean;
  /** Covers nodes, edges, gaps and conflicts, but no time and no receipt. Two reads of the same state are equal. */
  contentDigest: string;
};

/** Every place where R2 can keep a bucket apart. The same name can exist in each. Knowing the list does not mean that an account has them. */
export const R2_JURISDICTIONS = ['default', 'eu', 'us', 'fedramp', 'fedramp-high'] as const;
export type R2Jurisdiction = (typeof R2_JURISDICTIONS)[number];
/** Binding types that point to something in the account that has no node here. Types without a resource, such as text, are left out on purpose. */
const UNSUPPORTED: ReadonlySet<string> = new Set(['hyperdrive', 'pipelines', 'secrets_store_secret', 'analytics_engine', 'mtls_certificate', 'dispatch_namespace', 'vpc_service', 'vpc_network', 'ai_search', 'ai_search_namespace', 'send_email', 'artifacts', 'messaging', 'k2', 'flagship', 'worker_loader']);
const NO_RESOURCE: ReadonlySet<string> = new Set(['ai', 'assets', 'browser', 'data_blob', 'images', 'inherit', 'json', 'media', 'plain_text', 'ratelimit', 'secret_key', 'secret_text', 'text_blob', 'version_metadata', 'wasm_module']);
const SUPPORTED: ReadonlySet<string> = new Set(['d1', 'durable_object_namespace', 'kv_namespace', 'queue', 'r2_bucket', 'service', 'vectorize', 'workflow']);

const LISTS: readonly { operation: string; kind: NodeKind; id?: string }[] = [
  { operation: 'account.get', kind: 'account' }, { operation: 'zones.list', kind: 'zone', id: 'id' }, { operation: 'workers.list', kind: 'worker', id: 'id' }, { operation: 'd1.list', kind: 'd1', id: 'id' }, 
  { operation: 'kv.list', kind: 'kv', id: 'id' }, { operation: 'queues.list', kind: 'queue', id: 'id' }, { operation: 'durable_objects.list', kind: 'durable_object', id: 'id' }, { operation: 'vectorize.list', kind: 'vectorize' }, { operation: 'ai_gateway.list', kind: 'ai_gateway' },
  { operation: 'workflows.list', kind: 'workflow', id: 'id' }, { operation: 'containers.list', kind: 'container', id: 'id' },
];
/** Bindings and their target kind. The value is a name or an id, whichever the API gives. */
const BINDINGS: Readonly<Record<string, ResourceKind>> = { d1: 'd1', kv: 'kv', r2: 'r2', queue: 'queue', durableObject: 'durable_object', vectorize: 'vectorize', worker: 'worker', workflow: 'workflow' };
/** After these, every further call would fail in the same way. */
const FINAL: ReadonlySet<ErrorCode> = new Set(['AUTHORITY_ENDED', 'CANCELLED', 'RATE_LIMITED', 'INTERNAL']);
const text = (v: JsonValue | undefined): string | null => (typeof v === 'string' ? v : null);
const objects = (v: JsonValue | undefined): Item[] => (Array.isArray(v) ? (v as Item[]) : []);
const order = <T>(list: T[], key: (x: T) => string): T[] => list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

export type InventoryOptions = {
  targets?: readonly string[]; pageSize?: number; signal?: AbortSignal;
  /** By target alias, the R2 jurisdictions that the owner of the account allows to be read. Without an entry only `default` is read. */
  r2Jurisdictions?: Readonly<Record<string, readonly R2Jurisdiction[]>>;
};

/**
 * Reads everything the project may see and joins it to a graph. It uses the connector like any other
 * client, so it has no more access than the caller. What could not be read becomes a gap, never an
 * empty list.
 */
export async function readInventory(connector: Connector, options: InventoryOptions = {}): Promise<Inventory> {
  const available = new Map(connector.discover().map((d) => [d.operation.id, d]));
  const nodes = new Map<string, InventoryNode>();
  const edges: InventoryEdge[] = [];
  const sources: InventorySource[] = [];
  const gaps: Gap[] = [];
  const conflicts: Conflict[] = [];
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
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      if (stopped) return gap(stopped);
      const answer = await connector.invoke(operation, { target, ...input, ...paged, ...(cursor === null ? {} : { cursor }) }, options.signal ? { signal: options.signal } : {});
      if (!answer.ok) { if (FINAL.has(answer.code)) stopped = answer.code; return gap(answer.code); }
      const { data } = answer;
      items.push(...data.items); receipts.push(answer.receipt);
      for (const f of data.flags) flags.add(f);
      cursor = data.page.nextCursor;
      // A cursor that comes back a second time would read the same page for ever.
      if (cursor !== null && cursors.has(cursor)) return gap('RESPONSE_MALFORMED');
      if (cursor !== null) cursors.add(cursor);
      if (cursor === null) {
        const id = `${target}/${operation}${about === null ? '' : `/${about}`}`;
        sources.push({ id, operation, target, about, observedAt: data.observedAt, receipts, itemsDigest: digestOf(items), coverage: data.coverage });
        return { items, source: id };
      }
    }
  }
  const nodeId = (target: string, kind: NodeKind, name: string): string => `${target}/${kind}/${name}`;
  const at = (target: string, kind: NodeKind, value: string): string | null => {
    if (nodes.has(nodeId(target, kind, value))) return nodeId(target, kind, value);
    for (const n of nodes.values()) if (n.target === target && n.kind === kind && n.providerId === value) return n.id;
    return null;
  };
  const link = (target: string, from: string, value: JsonValue | undefined, kind: ResourceKind, type: EdgeType, label: string, source: string): void => {
    const v = text(value);
    if (v === null) return;
    if (v === OUTSIDE) { edges.push({ from, to: null, type, label, source, state: 'outside' }); return; }
    const to = at(target, kind, v);
    if (to !== null) { edges.push({ from, to, type, label, source, state: 'resolved' }); return; }
    // Only a complete list can show that something is missing. Without one, nobody knows.
    if (listed.has(`${target}/${kind}`)) conflicts.push({ code: 'DANGLING_REFERENCE', node: from, detail: `${type} ${label} names a ${kind} that the provider does not list` });
    else edges.push({ from, to: null, type, label, source, state: 'configured' });
  };
  /**
   * A bucket name says nothing about its jurisdiction. If the settings name one, that bucket is meant.
   * If they do not, the reference is certain only when every jurisdiction was read and one has the name.
   */
  const linkBucket = (target: string, from: string, value: JsonValue | undefined, said: string | null, label: string, source: string): void => {
    const v = text(value);
    if (v === null) return;
    if (v === OUTSIDE) { edges.push({ from, to: null, type: 'binds', label, source, state: 'outside' }); return; }
    const found = (said === null ? R2_JURISDICTIONS : [said]).map((j) => nodeId(target, 'r2', `${j}/${v}`)).filter((id) => nodes.has(id));
    const all = listed.has(said === null ? `${target}/r2` : `${target}/r2/${said}`);
    if (found.length === 0 && all) { conflicts.push({ code: 'DANGLING_REFERENCE', node: from, detail: `binds ${label} names a r2 that the provider does not list` }); return; }
    const [only = null, second] = found;
    edges.push({ from, to: second === undefined ? only : null, type: 'binds', label, source, state: only !== null && second === undefined && (said !== null || all) ? 'resolved' : 'configured' });
  };

  const views = connector.targets().filter((t) => !options.targets || options.targets.includes(t.target));
  for (const { target, environment, resources } of views) {
    const add = (kind: NodeKind, name: string, providerId: string | null, item: Item, source: string): string => {
      const id = nodeId(target, kind, name);
      if (nodes.has(id)) { conflicts.push({ code: 'DUPLICATE', node: id, detail: `the provider lists this ${kind} twice` }); return id; }
      const { name: _name, id: _id, modifiedOn, createdOn, ...attributes } = item;
      nodes.set(id, { id, kind, target, environment, name, providerId, changedOn: text(modifiedOn) ?? text(createdOn), attributes, source });
      return id;
    };
    for (const l of LISTS) {
      const scope = l.kind === 'account' || l.kind === 'dns_record' ? '*' : resources[l.kind];
      if (!scope?.length) continue;
      const got = await read(l.operation, target, null, {});
      if (!got) continue;
      listed.add(`${target}/${l.kind}`);
      for (const item of got.items) add(l.kind, l.kind === 'account' ? target : String(item['name']), l.id ? text(item[l.id]) : null, item, got.source);
      if (scope !== '*') for (const name of scope) if (at(target, l.kind, name) === null) conflicts.push({ code: 'MISSING_FROM_PROVIDER', node: nodeId(target, l.kind, name), detail: `the profile names this ${l.kind}, but the provider does not list it` });
    }
    if (resources.r2?.length) {
      const allowed = new Set(options.r2Jurisdictions?.[target] ?? ['default']);
      const param = available.get('r2.list')?.operation.input['jurisdiction'];
      for (const j of R2_JURISDICTIONS) {
        if (!allowed.has(j)) { gaps.push({ operation: 'r2.list', target, about: j, code: 'NOT_AUTHORIZED' }); continue; }
        // Without the parameter the connector can only ask for the default one.
        const canAsk = param?.type === 'enum' && param.values.includes(j);
        if (j !== 'default' && !canAsk) { gaps.push({ operation: 'r2.list', target, about: j, code: 'NOT_DISCOVERED' }); continue; }
        const got = await read('r2.list', target, j, canAsk ? { jurisdiction: j } : {});
        if (!got) continue;
        // If the choice got lost on the way, the service answers with the default buckets. Those must not pass as others.
        if (got.items.some((b) => (text(b['jurisdiction']) ?? 'default') !== j)) { gaps.push({ operation: 'r2.list', target, about: j, code: 'RESPONSE_DRIFT' }); sources.splice(sources.findIndex((s) => s.id === got.source), 1); continue; }
        listed.add(`${target}/r2/${j}`);
        for (const item of got.items) add('r2', `${j}/${String(item['name'])}`, null, item, got.source);
      }
      if (R2_JURISDICTIONS.every((j) => listed.has(`${target}/r2/${j}`))) {
        listed.add(`${target}/r2`);
        if (resources.r2 !== '*') for (const name of resources.r2) if (!R2_JURISDICTIONS.some((j) => nodes.has(nodeId(target, 'r2', `${j}/${name}`)))) conflicts.push({ code: 'MISSING_FROM_PROVIDER', node: nodeId(target, 'r2', name), detail: 'the profile names this r2, but the provider does not list it' });
      }
    }
    const each = (kind: ResourceKind): InventoryNode[] => [...nodes.values()].filter((n) => n.target === target && n.kind === kind);
    /** The value that the connector expects for a resource: its name, or its id where the profile says `*`. */
    const handle = (n: InventoryNode, as: 'name' | 'id'): string => (as === 'id' && resources[n.kind as ResourceKind] === '*' ? n.providerId ?? n.name : n.name);

    for (const zone of each('zone')) {
      const records = await read('dns.records.list', target, zone.name, { zone: zone.name });
      for (const r of records?.items ?? []) edges.push({ from: zone.id, to: add('dns_record', `${String(r['type'])} ${String(r['name'])} ${String(r['id'])}`, text(r['id']), r, String(records?.source)), type: 'contains', label: String(r['type']), source: String(records?.source), state: 'resolved' });
      const routes = resources.worker?.length ? await read('workers.routes.list', target, zone.name, { zone: zone.name }) : null;
      for (const r of routes?.items ?? []) link(target, zone.id, r['worker'], 'worker', 'routes_to', String(r['pattern']), String(routes?.source));
    }
    for (const worker of each('worker')) {
      const settings = await read('workers.settings.get', target, worker.name, { worker: worker.name });
      for (const s of settings?.items ?? []) {
        const { bindings, tailConsumers, ...rest } = s;
        worker.attributes = { ...worker.attributes, ...rest, bindings: objects(bindings).map((b) => ({ name: b['name'] ?? null, type: b['type'] ?? null })) };
        for (const b of objects(bindings)) {
          const type = String(b['type']); const label = String(b['name']); const from = String(settings?.source);
          for (const [field, kind] of Object.entries(BINDINGS)) if (kind === 'r2') linkBucket(target, worker.id, b[field], text(b['jurisdiction']), label, from); else link(target, worker.id, b[field], kind, 'binds', label, from);
          // The Worker uses it, and nobody here can read it. A type that is new to this list is treated in the same way.
          if (UNSUPPORTED.has(type) || !(SUPPORTED.has(type) || NO_RESOURCE.has(type))) {
            edges.push({ from: worker.id, to: null, type: 'binds', label: `${label} (${UNSUPPORTED.has(type) ? type : 'unknown type'})`, source: from, state: 'configured' });
            gaps.push({ operation: 'workers.settings.get', target, about: `${worker.name}/${label}`, code: 'UNSUPPORTED_BINDING' });
          }
        }
        for (const t of objects(tailConsumers)) link(target, worker.id, t['worker'], 'worker', 'tails', 'tail', String(settings?.source));
      }
      const schedules = await read('workers.schedules.list', target, worker.name, { worker: worker.name });
      if (schedules) worker.attributes = { ...worker.attributes, schedules: schedules.items.map((s) => s['cron'] ?? null) };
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
  };
  const times = sources.map((s) => s.observedAt).sort();
  return {
    schemaVersion: '1.0.0', kind: 'CloudflareInventory', project: connector.project, registryDigest: connector.registryDigest, startedAt: times[0] ?? '', finishedAt: times.at(-1) ?? '',
    ...content, sources: order(sources, (s) => s.id), flags: [...flags].sort(), complete: content.gaps.length === 0, contentDigest: digestOf(content),
  };
}

/** Reads that are older than allowed. Decide on none of them, and read again. */
export const staleSources = (inventory: Inventory, clock: Clock, maxAgeMs: number): string[] => inventory.sources.filter((s) => clock.nowMs() - parseUtc(s.observedAt) > maxAgeMs).map((s) => s.id);

/** The name of a bucket is `<jurisdiction>/<bucket>`. */
export type Intended = { target: string; kind: NodeKind; name: string };
/** Compares what somebody intended, for example from a Wrangler file, with what was read. `unavailable` means unknown, not absent. */
export function reconcile(intended: readonly Intended[], inventory: Inventory): Record<'present' | 'missing' | 'unavailable' | 'unexpected', string[]> {
  const id = (i: Intended): string => `${i.target}/${i.kind}/${i.name}`;
  const nodes = new Set(inventory.nodes.map((n) => n.id));
  const read = new Set(inventory.sources.filter((s) => s.about === null || s.operation === 'r2.list').map((s) => (s.operation === 'r2.list' ? `${s.target}/r2/${String(s.about)}` : `${s.target}/${LISTS.find((l) => l.operation === s.operation)?.kind ?? ''}`)));
  const list = (i: Intended): string => (i.kind === 'r2' ? `${i.target}/r2/${i.name.split('/')[0] ?? ''}` : `${i.target}/${i.kind}`);
  const wanted = new Set(intended.map(id));
  const kinds = new Set(intended.map((i) => `${i.target}/${i.kind}`));
  const absent = intended.filter((i) => !nodes.has(id(i)));
  return {
    present: [...wanted].filter((i) => nodes.has(i)).sort(),
    missing: absent.filter((i) => read.has(list(i))).map(id).sort(),
    unavailable: absent.filter((i) => !read.has(list(i))).map(id).sort(),
    // Only kinds that the intention covers. Silence about a kind is not a claim that it is empty.
    unexpected: inventory.nodes.filter((n) => kinds.has(`${n.target}/${n.kind}`) && !wanted.has(n.id)).map((n) => n.id).sort(),
  };
}
