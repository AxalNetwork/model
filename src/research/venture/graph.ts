import { digestOf } from '#shared';
import { evaluateRights, isRevoked, ledgerHead, verifyLedger, type LedgerEntry } from '../../intake/index.ts';
import { queryOf, validatedSeed, type Alias, type DiscoveryResult, type Entity, type EntityKey, type EntityView, type EvidenceResult,
  type ExactResult, type ExplanationResult, type Fact, type GraphSeed, type Link, type LinkResult, type MandateFilter, type MatchResult, type Query, type Relationship,
  type SnapshotResult, type Source, type Unavailable, type VentureClock, type VentureHost } from './contract.ts';
import { byId, publicAlias, rank } from './match.ts';
import { currentPeriod, explainPaths, factGroups, factState, groupBy, mandateEvidence, relationships, relevant } from './projection.ts';

const UNAVAILABLE: Unavailable = Object.freeze({ state: 'unavailable' });
type View = { allows: (source: Source) => boolean; entity: (id: string) => Entity | undefined };

const keyOf = ({ kind, registry, key }: EntityKey) => `${kind}/${registry}/${key}`;
const entityGroup = (scope: string, kind: Entity['kind']) => `${scope}/${kind}`;
function index(rows: GraphSeed) {
  return {
    entities: new Map(rows.entities.map(one => [one.id, one])),
    kinds: groupBy(rows.entities, one => entityGroup(one.scope, one.kind)),
    exact: groupBy(rows.identities, one => keyOf(one.key)),
    domains: groupBy(rows.aliases, one => one.domain),
    locations: groupBy(rows.aliases, one => one.location),
    aliases: groupBy(rows.aliases, one => one.entity),
    facts: groupBy(rows.facts, one => one.entity),
    outward: groupBy(rows.links, one => one.from),
    inward: groupBy(rows.links, one => one.to),
  };
}

/** A read-only, synthetic graph. Neither a name nor a candidate score can write a reviewed identity. */
export class VentureGraph {
  readonly #host: VentureHost;
  readonly #clock: VentureClock;
  readonly #rows: GraphSeed;
  #index: ReturnType<typeof index>;
  #head = { seq: 0, digest: 'genesis' };

  constructor(seed: unknown, host: VentureHost, clock: VentureClock) {
    this.#rows = validatedSeed(seed);
    for (const rows of [this.#rows.entities, this.#rows.identities, this.#rows.aliases, this.#rows.facts, this.#rows.links]) {
      rows.sort(byId);
    }
    this.#index = index(this.#rows);
    this.#host = host;
    this.#clock = clock;
  }

  async resolveExact(input: unknown): Promise<ExactResult> {
    const q = queryOf('exact', input);
    if (!q) return UNAVAILABLE;
    return this.#read(q, view => (this.#index.exact.get(keyOf(q.key)) ?? []).flatMap(identity => {
      if (!currentPeriod(identity, q) || identity.reviewedAt > q.knownAt || !view.allows(identity.source) || !view.allows(identity.decision)) return [];
      const entity = view.entity(identity.entity);
      return entity ? [{ identity, entity: this.#entityView(entity, view, q) }] : [];
    }), identities => {
      const first = identities[0];
      if (!first) return UNAVAILABLE;
      if (identities.some(item => item.entity.id !== first.entity.id)) return { state: 'conflicted' };
      return { state: 'matched', entity: first.entity, identities: identities.map(one => one.identity) };
    });
  }

  async candidates(input: unknown): Promise<MatchResult> {
    const q = queryOf('match', input);
    if (!q) return UNAVAILABLE;
    return this.#read(q, view => {
      const domain = q.domain !== null ? this.#index.domains.get(q.domain) : undefined;
      const location = q.location !== null ? this.#index.locations.get(q.location) : undefined;
      const blocked = new Set([...(domain ?? []), ...(location ?? [])]);
      const entities = new Map<string, EntityView>();
      return [...blocked].sort(byId).flatMap(alias => {
        if (!currentPeriod(alias, q) || !view.allows(alias.source)) return [];
        const entity = view.entity(alias.entity);
        if (entity?.kind !== q.kind) return [];
        const visible = entities.get(entity.id) ?? this.#entityView(entity, view, q);
        entities.set(entity.id, visible);
        return [{ alias, entity: visible }];
      });
    }, aliases => rank(q, aliases));
  }

  async evidence(input: unknown): Promise<EvidenceResult> {
    const q = queryOf('evidence', input);
    if (!q) return UNAVAILABLE;
    return this.#read(q, view => view.entity(q.entity) ? this.#facts(q.entity, view, q).filter(f => f.metric === q.metric) : null, facts => {
      if (facts === null) return UNAVAILABLE;
      if (!facts.length) return { state: 'unknown' };
      return { state: factState(facts, q), observations: facts };
    });
  }

  async links(input: unknown): Promise<LinkResult> {
    const q = queryOf('links', input);
    if (!q) return UNAVAILABLE;
    return this.#read(q, view => {
      if (!view.entity(q.entity)) return null;
      const rows = q.direction === 'out' ? this.#index.outward : this.#index.inward;
      return this.#links((rows.get(q.entity) ?? []).filter(l => l.relation === q.relation), view, q);
    }, rows => {
      if (rows === null) return UNAVAILABLE;
      if (!rows.length) return { state: 'unknown' };
      const links = rows.map(({ presence: _presence, ...link }) => link);
      const state = links.some(one => one.state === 'conflicted') ? 'conflicted'
        : links.every(one => one.state === 'recorded') ? 'recorded' : 'uncertain';
      return { state, links };
    });
  }

  async snapshot(input: unknown): Promise<SnapshotResult> {
    const q = queryOf('snapshot', input);
    if (!q) return UNAVAILABLE;
    return this.#read(q, view => {
      const entity = view.entity(q.entity);
      if (!entity) return UNAVAILABLE;
      return { state: 'found' as const, entity: this.#entityView(entity, view, q),
        facts: factGroups(this.#facts(q.entity, view, q), q), links: this.#adjacent(q.entity, view, q) };
    }, snapshot => snapshot);
  }

  async explain(input: unknown): Promise<ExplanationResult> {
    const q = queryOf('explain', input);
    if (!q || q.from === q.to) return UNAVAILABLE;
    return this.#read(q, view => {
      if (!view.entity(q.from) || !view.entity(q.to)) return UNAVAILABLE;
      return { state: 'found' as const, ...explainPaths(q, id => this.#adjacent(id, view, q)) };
    }, explanation => explanation);
  }

  async discover(input: unknown): Promise<DiscoveryResult> {
    const q = queryOf('discover', input), mandate = q?.mandate;
    if (!q || (mandate && !mandate.stage && !mandate.market && !mandate.ticket)) return UNAVAILABLE;
    const bounds = mandate?.ticket;
    if (bounds && ((bounds.atLeast === null && bounds.atMost === null) ||
      (bounds.atLeast !== null && bounds.atMost !== null && bounds.atLeast > bounds.atMost))) {
      return UNAVAILABLE;
    }
    return this.#read(q, view => {
      const matches: Extract<DiscoveryResult, { state: 'found' }>['matches'] = [];
      for (const entity of this.#index.kinds.get(entityGroup(q.scope, q.kind)) ?? []) {
        if (!view.entity(entity.id)) continue;
        const mandates = mandate ? this.#mandates(entity.id, view, q, mandate) : [];
        if (mandate && !mandates.length) continue;
        matches.push({ entity: this.#entityView(entity, view, q), mandates });
        if (matches.length > q.limit) break;
      }
      return { state: 'found' as const, matches: matches.slice(0, q.limit), more: matches.length > q.limit };
    }, discovery => discovery);
  }

  #mandates(id: string, view: View, q: Query, filter: MandateFilter) {
    const rows = (this.#index.outward.get(id) ?? []).filter(l => l.relation === 'holds-mandate');
    return this.#links(rows, view, q).flatMap(relationship => {
      const entity = view.entity(relationship.to);
      if (!entity || relationship.presence !== 'present') return [];
      const evidence = mandateEvidence(this.#facts(entity.id, view, q), filter, q);
      return evidence ? [{ entity: this.#entityView(entity, view, q), relationship, evidence }] : [];
    });
  }

  #entityView(entity: Entity, view: View, q: Query): EntityView {
    const { id, kind, source, observedAt } = entity;
    const aliases = (this.#index.aliases.get(id) ?? []).filter(one => currentPeriod(one, q) && view.allows(one.source)).map(publicAlias);
    return { id, kind, source, observedAt, aliases };
  }

  #facts(id: string, view: View, q: Query): Fact[] {
    return (this.#index.facts.get(id) ?? []).filter(f => relevant(f, q) && view.allows(f.source));
  }

  #adjacent(id: string, view: View, q: Query): Relationship[] {
    return this.#links([...(this.#index.outward.get(id) ?? []), ...(this.#index.inward.get(id) ?? [])], view, q);
  }

  #links(rows: Link[], view: View, q: Query): Relationship[] {
    return relationships(rows.filter(l => relevant(l, q) && view.allows(l.source) && !!view.entity(l.from) && !!view.entity(l.to)), q);
  }

  /** Recheck the authorized projection just before releasing derived evidence. */
  async #read<T, R>(q: Query, select: (view: View) => T, compute: (rows: T) => R | Promise<R>): Promise<R | Unavailable> {
    try {
      const before = await this.#project(q, select);
      if (!before) return UNAVAILABLE;
      const snapshot = digestOf(before.rows);
      const value = await compute(before.rows);
      const after = await this.#project(q, select);
      return after && after.principal === before.principal && digestOf(after.rows) === snapshot ? structuredClone(value) : UNAVAILABLE;
    } catch { return UNAVAILABLE; }
  }

  async #project<T>(q: Query, select: (view: View) => T): Promise<{ principal: string; rows: T } | null> {
    const state = await this.#host.current();
    if (!state) return null;
    const now = this.#clock.nowMs(), { reader, ledger, withdrawalHead } = state;
    const head = ledgerHead(ledger);
    if (withdrawalHead && (withdrawalHead.seq !== head.seq || withdrawalHead.digest !== head.digest)) return null;
    if (!this.#apply(ledger)) return null;
    if (!Number.isSafeInteger(now) || q.knownAt > now || !reader.principal || reader.purpose !== q.purpose ||
        !reader.scopes.includes(q.scope) || !reader.lanes.includes('research')) return null;
    const timestamp = new Date(now).toISOString();
    // Select synchronously under this authority. Its mutable inputs never cross the await for ranking.
    const scoped = groupBy(state.decisions.filter(row => row.project === q.scope), row => row.sourceKey);
    const checked = new Map<string, boolean>();
    const allows = ({ sourceKey, revision, contentDigest }: Source): boolean => {
      const key = `${sourceKey}/${revision}/${contentDigest}`;
      const known = checked.get(key);
      if (known !== undefined) return known;
      const permitted = evaluateRights(scoped.get(sourceKey) ?? [], ledger, { sourceKey, revision, contentDigest, use: 'retrieval',
        purpose: q.purpose, now: timestamp }).allowed;
      checked.set(key, permitted);
      return permitted;
    };
    const principal = reader.principal;
    const rows = select({
      allows,
      entity: id => {
        const row = this.#index.entities.get(id);
        return row?.scope === q.scope && row.observedAt <= q.knownAt && allows(row.source) ? row : undefined;
      },
    });
    return { principal, rows };
  }

  #apply(ledger: readonly LedgerEntry[]): boolean {
    verifyLedger(ledger);
    const head = ledgerHead(ledger);
    if (head.seq < this.#head.seq || (this.#head.seq > 0 && ledger[this.#head.seq - 1]?.digest !== this.#head.digest)) return false;
    if (head.seq === this.#head.seq) return true;
    const appended = ledger.slice(this.#head.seq);
    const withdrawn = (source: Source) => isRevoked(appended, { ...source, use: 'retrieval' });
    this.#rows.entities = this.#rows.entities.filter(row => !withdrawn(row.source));
    const retainedEntities = new Set(this.#rows.entities.map(row => row.id));
    const retained = (row: Alias | Fact) => retainedEntities.has(row.entity) && !withdrawn(row.source);
    this.#rows.aliases = this.#rows.aliases.filter(retained);
    this.#rows.facts = this.#rows.facts.filter(retained);
    this.#rows.identities = this.#rows.identities.filter(row => retainedEntities.has(row.entity) && !withdrawn(row.source) && !withdrawn(row.decision));
    this.#rows.links = this.#rows.links.filter(row => retainedEntities.has(row.from) && retainedEntities.has(row.to) && !withdrawn(row.source));
    this.#index = index(this.#rows);
    this.#head = head;
    return true;
  }
}
