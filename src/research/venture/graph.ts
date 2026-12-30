import { canonicalize, digestOf } from '#shared';
import { evaluateRights, isRevoked, ledgerHead, verifyLedger, type LedgerEntry } from '../../intake/index.ts';
import { queryOf, validatedSeed, type Alias, type Entity, type EntityView, type EvidenceResult, type ExactResult,
  type Fact, type GraphSeed, type Link, type LinkResult, type MatchResult, type Query, type Source, type Unavailable,
  type VentureClock, type VentureHost, type Window } from './contract.ts';
import { byId, inBlock, publicAlias, rank } from './match.ts';

const UNAVAILABLE: Unavailable = Object.freeze({ state: 'unavailable' });
type View = { principal: string; allows: (source: Source) => boolean; entity: (id: string) => Entity | undefined };

function currentPeriod(row: Window, q: Query): boolean {
  return row.observedAt <= q.knownAt && row.effectiveFrom !== null && row.effectiveFrom <= q.effectiveAt &&
    (row.effectiveTo === null || q.effectiveAt < row.effectiveTo);
}
function relevant(row: Window, q: Query): boolean {
  return currentPeriod(row, q) || (row.effectiveFrom === null && row.observedAt <= q.knownAt);
}

/** A read-only, synthetic graph. Neither a name nor a candidate score can write a reviewed identity. */
export class VentureGraph {
  readonly #host: VentureHost;
  readonly #clock: VentureClock;
  readonly #rows: GraphSeed;
  readonly #entities: Map<string, Entity>;
  #head = { seq: 0, digest: 'genesis' };

  constructor(seed: unknown, host: VentureHost, clock: VentureClock) {
    this.#rows = validatedSeed(seed);
    for (const rows of [this.#rows.entities, this.#rows.identities, this.#rows.aliases, this.#rows.facts, this.#rows.links]) {
      rows.sort(byId);
    }
    this.#entities = new Map(this.#rows.entities.map(one => [one.id, one]));
    this.#host = host;
    this.#clock = clock;
  }

  async resolveExact(input: unknown): Promise<ExactResult> {
    const q = queryOf('exact', input);
    if (!q) return UNAVAILABLE;
    return this.#read(q, view => this.#rows.identities.flatMap(identity => {
      if (identity.key.kind !== q.key.kind || identity.key.registry !== q.key.registry || identity.key.key !== q.key.key ||
          !currentPeriod(identity, q) || identity.reviewedAt > q.knownAt || !view.allows(identity.source) || !view.allows(identity.decision)) return [];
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
    return this.#read(q, view => this.#rows.aliases.flatMap(alias => {
      if (!currentPeriod(alias, q) || !view.allows(alias.source) || !inBlock(q, alias)) return [];
      const entity = view.entity(alias.entity);
      return entity?.kind === q.kind ? [{ alias, entity: this.#entityView(entity, view, q) }] : [];
    }), aliases => rank(q, aliases));
  }

  async evidence(input: unknown): Promise<EvidenceResult> {
    const q = queryOf('evidence', input);
    if (!q) return UNAVAILABLE;
    return this.#read(q, view => {
      const entity = view.entity(q.entity);
      if (!entity) return null;
      return this.#rows.facts.filter(fact => fact.entity === entity.id && fact.metric === q.metric &&
        relevant(fact, q) && view.allows(fact.source));
    }, facts => {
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
      return this.#rows.links.filter(link => link.relation === q.relation && link[q.direction === 'out' ? 'from' : 'to'] === q.entity &&
        relevant(link, q) && view.allows(link.source) && !!view.entity(link.from) && !!view.entity(link.to));
    }, rows => {
      if (rows === null) return UNAVAILABLE;
      if (!rows.length) return { state: 'unknown' };
      const endpoints = new Map<string, Link[]>();
      for (const row of rows) {
        const pair = `${row.from}/${row.to}`;
        endpoints.set(pair, [...endpoints.get(pair) ?? [], row]);
      }
      const links = [...endpoints.values()].map(observations => {
        const { from, to, relation } = observations[0]!;
        return { from, to, relation, state: linkState(observations, q), observations };
      }).sort((a, b) => byId({ id: `${a.from}/${a.to}` }, { id: `${b.from}/${b.to}` }));
      const state = links.some(one => one.state === 'conflicted') ? 'conflicted'
        : links.every(one => one.state === 'recorded') ? 'recorded' : 'uncertain';
      return { state, links };
    });
  }

  #entityView(entity: Entity, view: View, q: Query): EntityView {
    const { id, kind, source, observedAt } = entity;
    const aliases = this.#rows.aliases.filter(one => one.entity === id && currentPeriod(one, q) && view.allows(one.source)).map(publicAlias);
    return { id, kind, source, observedAt, aliases };
  }

  /**
   * Compare the authorized projection just before release. An unrelated withdrawal need not change
   * the answer. A change to anything that informed the answer withholds it without leaking why.
   */
  async #read<T, R>(q: Query, select: (view: View) => T, compute: (rows: T) => R | Promise<R>): Promise<R | Unavailable> {
    try {
      const before = await this.#view(q);
      if (!before) return UNAVAILABLE;
      const rows = select(before), snapshot = digestOf(rows);
      const value = await compute(rows);
      const after = await this.#view(q);
      return after && after.principal === before.principal && digestOf(select(after)) === snapshot ? structuredClone(value) : UNAVAILABLE;
    } catch { return UNAVAILABLE; }
  }

  async #view(q: Query): Promise<View | null> {
    const state = await this.#host.current();
    if (!state) return null;
    const { reader, ledger, decisions } = structuredClone(state);
    if (!this.#apply(ledger)) return null;
    const now = this.#clock.nowMs();
    if (!Number.isSafeInteger(now) || q.knownAt > now || !reader.principal || reader.purpose !== q.purpose ||
        !reader.scopes.includes(q.scope) || !reader.lanes.includes('research')) return null;
    const timestamp = new Date(now).toISOString();
    const scoped = decisions.filter(row => row.project === q.scope);
    const checked = new Map<string, boolean>();
    const allows = ({ sourceKey, revision, contentDigest }: Source): boolean => {
      const key = `${sourceKey}/${revision}/${contentDigest}`;
      const known = checked.get(key);
      if (known !== undefined) return known;
      const permitted = evaluateRights(scoped, ledger, { sourceKey, revision, contentDigest, use: 'retrieval',
        purpose: q.purpose, now: timestamp }).allowed;
      checked.set(key, permitted);
      return permitted;
    };
    return {
      principal: reader.principal, allows,
      entity: id => {
        const row = this.#entities.get(id);
        return row?.scope === q.scope && row.observedAt <= q.knownAt && allows(row.source) ? row : undefined;
      },
    };
  }

  #apply(ledger: readonly LedgerEntry[]): boolean {
    verifyLedger(ledger);
    const head = ledgerHead(ledger);
    if (head.seq < this.#head.seq || (this.#head.seq > 0 && ledger[this.#head.seq - 1]?.digest !== this.#head.digest)) return false;
    if (head.seq === this.#head.seq) return true;
    const appended = ledger.slice(this.#head.seq);
    const withdrawn = (source: Source) => isRevoked(appended, { ...source, use: 'retrieval' });
    this.#rows.entities = this.#rows.entities.filter(row => {
      const remove = withdrawn(row.source);
      if (remove) this.#entities.delete(row.id);
      return !remove;
    });
    const retained = (row: Alias | Fact) => this.#entities.has(row.entity) && !withdrawn(row.source);
    this.#rows.aliases = this.#rows.aliases.filter(retained);
    this.#rows.facts = this.#rows.facts.filter(retained);
    this.#rows.identities = this.#rows.identities.filter(row => this.#entities.has(row.entity) && !withdrawn(row.source) && !withdrawn(row.decision));
    this.#rows.links = this.#rows.links.filter(row => this.#entities.has(row.from) && this.#entities.has(row.to) && !withdrawn(row.source));
    this.#head = head;
    return true;
  }
}
function factState(facts: Fact[], q: Query): 'recorded' | 'uncertain' | 'conflicted' {
  if (facts.some(one => one.assertion === 'conflicted')) return 'conflicted';
  const actual = facts.filter(one => one.assertion === 'actual' && one.effectiveFrom !== null && one.value.kind !== 'unknown' &&
    (one.value.kind !== 'amount' || (one.value.minorUnits !== null && one.value.currency !== null)));
  const currencies = new Set(actual.flatMap(one => one.value.kind === 'amount' ? [one.value.currency] : []));
  if (currencies.size > 1) return 'uncertain';
  const vocabularies = new Set(actual.flatMap(one => one.value.kind === 'term' ? [one.value.vocabulary] : []));
  if (vocabularies.size > 1) return 'uncertain';
  if (new Set(actual.map(one => canonicalize(one.value))).size > 1) {
    // Separate reported market or stage terms can coexist. Only evidence can assert their exclusivity.
    return actual.every(one => one.value.kind === 'term') ? 'uncertain' : 'conflicted';
  }
  return actual.length === facts.length && q.effectiveAt <= q.knownAt ? 'recorded' : 'uncertain';
}
function linkState(links: Link[], q: Query): 'recorded' | 'uncertain' | 'conflicted' {
  const actual = links.filter(one => one.assertion === 'actual' && one.effectiveFrom !== null);
  if (links.some(one => one.assertion === 'conflicted') || new Set(actual.map(one => one.stance)).size > 1) return 'conflicted';
  return links.length === actual.length && q.effectiveAt <= q.knownAt ? 'recorded' : 'uncertain';
}
