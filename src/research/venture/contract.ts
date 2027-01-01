import { AxalError, compileSchema, type Clock } from '#shared';
import type { ledgerHead, LedgerEntry, RightsDecision } from '../../intake/index.ts';
import type { Reader } from '../../retrieval/index.ts';

export const VENTURE_VERSION = 'axal.venture-knowledge/1' as const;
export const VECTOR_VERSION = 'synthetic-concepts/1' as const;
export const VECTOR_FEATURES = ['operations', 'capital', 'growth', 'advisory'] as const;
export const KINDS = ['company', 'manager', 'fund', 'vehicle', 'programme', 'market', 'advisor', 'partner',
  'founder', 'investor', 'operating-partner', 'mandate', 'financing-event', 'milestone', 'service'] as const;
export const METRICS = ['focus', 'mandate-stage', 'mandate-market', 'ticket-size', 'fund-size', 'programme-deadline',
  'financing-amount', 'financing-date', 'milestone-date', 'service-category'] as const;
export const RELATIONS = ['managed-by', 'vehicle-of', 'participates-in', 'operates-in', 'advises', 'partners-with', 'affiliated-with',
  'founded-by', 'holds-mandate', 'raised-in', 'financed-by', 'has-milestone', 'offers-service', 'operates-for'] as const;
export const ASSERTIONS = ['actual', 'estimate', 'plan', 'conflicted'] as const;
export type EntityKind = typeof KINDS[number];
export type Metric = typeof METRICS[number];
export type Relation = typeof RELATIONS[number];
export type Assertion = typeof ASSERTIONS[number];

export interface Source {
  sourceKey: string;
  revision: string;
  contentDigest: string;
  locator: { kind: 'lines' | 'rows'; first: number; last: number };
}
/** A null start is an unknown effective period. A known start with a null end is open-ended. */
export interface Window { observedAt: number; effectiveFrom: number | null; effectiveTo: number | null }
type Observed = Window & { id: string; source: Source };
export interface Entity { id: string; kind: EntityKind; scope: string; observedAt: number; source: Source }
export interface EntityKey { kind: EntityKind; registry: string; key: string }
/** A trusted synthetic review imported as evidence; an alias or score cannot create it. */
export interface Identity extends Observed {
  entity: string;
  key: EntityKey;
  reviewedAt: number;
  preparedBy: string;
  reviewedBy: string;
  decision: Source;
}
export interface FeatureVector { version: typeof VECTOR_VERSION; values: [number, number, number, number] }
export interface Alias extends Observed {
  entity: string; name: string; domain: string | null; location: string | null; vector: FeatureVector | null;
}
export type Value =
  | { kind: 'term'; vocabulary: string; term: string }
  | { kind: 'amount'; minorUnits: number | null; currency: string | null }
  | { kind: 'date'; at: number }
  | { kind: 'unknown' };
export interface Fact extends Observed { entity: string; metric: Metric; assertion: Assertion; value: Value }
export interface Link extends Observed {
  from: string; to: string; relation: Relation; assertion: Assertion; stance: 'present' | 'absent';
}
export interface GraphSeed {
  version: typeof VENTURE_VERSION; mode: 'synthetic';
  entities: Entity[]; identities: Identity[]; aliases: Alias[]; facts: Fact[]; links: Link[];
}

export interface Query { scope: string; purpose: string; effectiveAt: number; knownAt: number }
export interface ExactQuery extends Query { key: EntityKey }
export interface MatchQuery extends Query {
  kind: EntityKind; name: string; domain: string | null; location: string | null; vector: FeatureVector | null; method: 'fuzzy' | 'semantic';
}
export interface EvidenceQuery extends Query { entity: string; metric: Metric }
export interface LinksQuery extends Query { entity: string; relation: Relation; direction: 'in' | 'out' }
export interface SnapshotQuery extends Query { entity: string }
export interface ExplainQuery extends Query { from: string; to: string; relations: readonly Relation[]; maxHops: 1 | 2; limit: number }
export interface MandateFilter {
  stage: { vocabulary: string; term: string } | null;
  market: { vocabulary: string; term: string } | null;
  /** Inclusive bounds in the stated currency's minor units. No conversion. */
  ticket: { currency: string; atLeast: number | null; atMost: number | null } | null;
}
export interface DiscoveryQuery extends Query { kind: EntityKind; mandate: MandateFilter | null; limit: number }

export interface VentureAuthority {
  reader: Pick<Reader, 'principal' | 'purpose' | 'scopes' | 'lanes'>;
  decisions: readonly RightsDecision[];
  ledger: readonly LedgerEntry[];
  /** Trusted current checkpoint outside any restored seed. Require it in a host that restores snapshots. */
  withdrawalHead?: ReturnType<typeof ledgerHead>;
}
export interface VentureHost {
  /** The authenticated research reader and live intake authority. The host resolves identity outside the query. */
  current(): Promise<VentureAuthority | null>;
}
export type VentureClock = Clock;
export type Unavailable = { state: 'unavailable' };
export type EntityView = { id: string; kind: EntityKind; observedAt: number; source: Source; aliases: PublicAlias[] };
export type PublicAlias = Omit<Alias, 'domain' | 'location' | 'vector'>;
export type ExactResult = Unavailable | { state: 'conflicted' } |
  { state: 'matched'; entity: EntityView; identities: Identity[] };
export type Candidate = { entity: EntityView; alias: PublicAlias; score: number };
export type MatchResult = Unavailable | { state: 'candidates' | 'ambiguous'; candidates: Candidate[] };
export type Outcome = 'recorded' | 'uncertain' | 'conflicted';
export type EvidenceResult = Unavailable | { state: 'unknown' } |
  { state: Outcome; observations: Fact[] };
export type LinkResult = Unavailable | { state: 'unknown' } |
  { state: Outcome; links: ObservedLink[] };
export type ObservedLink = { from: string; to: string; relation: Relation; state: Outcome; observations: Link[] };
export type Relationship = ObservedLink & { presence: 'present' | 'absent' | 'uncertain' | 'conflicted' };
export type SnapshotResult = Unavailable | {
  state: 'found'; entity: EntityView; facts: { metric: Metric; state: Outcome; observations: Fact[] }[]; links: Relationship[];
};
export type ExplanationResult = Unavailable | {
  state: 'found'; direct: Relationship[];
  paths: { steps: { direction: 'in' | 'out'; link: Relationship }[] }[]; more: boolean;
};
export type DiscoveryResult = Unavailable | {
  state: 'found'; matches: { entity: EntityView; mandates: { entity: EntityView; relationship: Relationship; evidence: Fact[] }[] }[];
  more: boolean;
};

const object = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const array = (items: object, maxItems: number) => ({ type: 'array', maxItems, items });
const nullable = (item: object) => ({ anyOf: [item, { type: 'null' }] });
const id = { type: 'string', pattern: '^syn-[a-z0-9][a-z0-9-]{0,62}$(?![\\s\\S])' };
const text = { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' };
const time = { type: 'integer', minimum: 0, maximum: 8_640_000_000_000_000 };
const line = { type: 'integer', minimum: 1, maximum: 1_000_000 };
const kind = { enum: KINDS };
const assertion = { enum: ASSERTIONS };
const domain = { type: 'string', maxLength: 120, pattern: '^[a-z0-9]+(?:[.-][a-z0-9]+)*\\.invalid$(?![\\s\\S])' };
const source = object({
  sourceKey: id, revision: id, contentDigest: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$(?![\\s\\S])' },
  locator: object({ kind: { enum: ['lines', 'rows'] }, first: line, last: line }),
});
const observed = { id, source, observedAt: time, effectiveFrom: nullable(time), effectiveTo: nullable(time) };
const key = object({ kind, registry: id, key: id });
const vector = object({ version: { const: VECTOR_VERSION },
  values: { type: 'array', minItems: VECTOR_FEATURES.length, maxItems: VECTOR_FEATURES.length, items: { type: 'integer', minimum: 0, maximum: 100 } } });
const features = { name: text, domain: nullable(domain), location: nullable(id), vector: nullable(vector) };
const units = { type: 'integer', minimum: 0, maximum: 1e15 };
const currency = { type: 'string', pattern: '^[A-Z]{3}$(?![\\s\\S])' };
const term = object({ vocabulary: id, term: text });
const value = { oneOf: [object({ kind: { const: 'term' }, vocabulary: id, term: text }),
  object({ kind: { const: 'amount' }, minorUnits: nullable(units),
    currency: nullable(currency) }),
  object({ kind: { const: 'date' }, at: time }), object({ kind: { const: 'unknown' } })] };
export const VENTURE_GRAPH_SCHEMA = object({
  version: { const: VENTURE_VERSION }, mode: { const: 'synthetic' },
  entities: array(object({ id, kind, scope: id, observedAt: time, source }), 1024),
  identities: array(object({ ...observed, entity: id, key, reviewedAt: time, preparedBy: id, reviewedBy: id, decision: source }), 2048),
  aliases: array(object({ ...observed, entity: id, ...features }), 2048),
  facts: array(object({ ...observed, entity: id, metric: { enum: METRICS }, assertion, value }), 4096),
  links: array(object({ ...observed, from: id, to: id, relation: { enum: RELATIONS }, assertion, stance: { enum: ['present', 'absent'] } }), 4096),
});
const baseQuery = { scope: id, purpose: text, effectiveAt: time, knownAt: time };
const querySchemas = {
  exact: compileSchema(object({ ...baseQuery, key })),
  match: compileSchema(object({ ...baseQuery, kind, ...features, method: { enum: ['fuzzy', 'semantic'] } })),
  evidence: compileSchema(object({ ...baseQuery, entity: id, metric: { enum: METRICS } })),
  links: compileSchema(object({ ...baseQuery, entity: id, relation: { enum: RELATIONS }, direction: { enum: ['in', 'out'] } })),
  snapshot: compileSchema(object({ ...baseQuery, entity: id })),
  explain: compileSchema(object({ ...baseQuery, from: id, to: id,
    relations: { ...array({ enum: RELATIONS }, RELATIONS.length), uniqueItems: true },
    maxHops: { enum: [1, 2] }, limit: { type: 'integer', minimum: 1, maximum: 20 } })),
  discover: compileSchema(object({ ...baseQuery, kind, limit: { type: 'integer', minimum: 1, maximum: 30 },
    mandate: nullable(object({ stage: nullable(term), market: nullable(term),
      ticket: nullable(object({ currency, atLeast: nullable(units), atMost: nullable(units) })) })) })),
};
type Queries = { exact: ExactQuery; match: MatchQuery; evidence: EvidenceQuery; links: LinksQuery;
  snapshot: SnapshotQuery; explain: ExplainQuery; discover: DiscoveryQuery };
export function queryOf<K extends keyof Queries>(kind: K, input: unknown): Queries[K] | null {
  return querySchemas[kind](input).length ? null : structuredClone(input) as Queries[K];
}

const issues = compileSchema(VENTURE_GRAPH_SCHEMA);
const ends: Record<Relation, [readonly EntityKind[], readonly EntityKind[]]> = {
  'managed-by': [['fund', 'vehicle'], ['manager']],
  'vehicle-of': [['vehicle'], ['fund']],
  'participates-in': [['company', 'fund'], ['programme']],
  'operates-in': [['company', 'fund', 'programme'], ['market']],
  advises: [['advisor'], ['company', 'fund', 'programme']],
  'partners-with': [['partner'], ['company', 'programme']],
  'affiliated-with': [['advisor', 'partner'], ['manager', 'company', 'programme']],
  'founded-by': [['company'], ['founder']],
  'holds-mandate': [['fund', 'vehicle', 'manager', 'investor'], ['mandate']],
  'raised-in': [['company'], ['financing-event']],
  'financed-by': [['financing-event'], ['investor', 'fund', 'vehicle']],
  'has-milestone': [['company', 'programme'], ['milestone']],
  'offers-service': [['advisor', 'partner', 'operating-partner', 'programme'], ['service']],
  'operates-for': [['operating-partner'], ['company', 'manager', 'programme']],
};
const hasValue: Record<Metric, Value['kind']> = {
  focus: 'term', 'mandate-stage': 'term', 'mandate-market': 'term',
  'ticket-size': 'amount', 'fund-size': 'amount', 'programme-deadline': 'date',
  'financing-amount': 'amount', 'financing-date': 'date', 'milestone-date': 'date', 'service-category': 'term',
};

const factSubject: Partial<Record<Metric, EntityKind>> = {
  'financing-amount': 'financing-event', 'financing-date': 'financing-event', 'milestone-date': 'milestone', 'service-category': 'service',
};

export function validatedSeed(input: unknown): GraphSeed {
  const invalid = () => new AxalError('VENTURE_GRAPH_INVALID', 'invalid synthetic graph or evidence references');
  if (issues(input).length) throw invalid();
  const seed = structuredClone(input) as GraphSeed;
  const rows = [...seed.entities, ...seed.identities, ...seed.aliases, ...seed.facts, ...seed.links];
  if (new Set(rows.map(row => row.id)).size !== rows.length ||
      rows.some(row => row.source.locator.last < row.source.locator.first) ||
      [...seed.identities, ...seed.aliases, ...seed.facts, ...seed.links].some(row =>
        row.effectiveTo !== null && (row.effectiveFrom === null || row.effectiveTo <= row.effectiveFrom))) throw invalid();
  const entities = new Map(seed.entities.map(one => [one.id, one]));
  const sourceDigests = new Map<string, string>();
  for (const ref of [...rows.map(row => row.source), ...seed.identities.map(row => row.decision)]) {
    const key = `${ref.sourceKey}/${ref.revision}`;
    const before = sourceDigests.get(key);
    if (before && before !== ref.contentDigest) throw invalid();
    sourceDigests.set(key, ref.contentDigest);
  }
  for (const row of seed.identities) if (entities.get(row.entity)?.kind !== row.key.kind ||
      row.reviewedAt < row.observedAt || row.preparedBy === row.reviewedBy ||
      row.decision.locator.last < row.decision.locator.first) throw invalid();
  for (const row of seed.aliases) if (!entities.has(row.entity)) throw invalid();
  for (const row of seed.facts) if (!entities.has(row.entity) ||
      (factSubject[row.metric] !== undefined && entities.get(row.entity)?.kind !== factSubject[row.metric]) ||
      (row.value.kind !== 'unknown' && row.value.kind !== hasValue[row.metric])) throw invalid();
  for (const row of seed.links) {
    const from = entities.get(row.from), to = entities.get(row.to);
    const [left, right] = ends[row.relation];
    if (!from || !to || from.scope !== to.scope || row.from === row.to ||
        !left.includes(from.kind) || !right.includes(to.kind)) throw invalid();
  }
  return seed;
}
