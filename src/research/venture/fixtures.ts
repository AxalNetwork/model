/** Synthetic worlds and labelled comparison examples. No imported research or executed model. */
import { digestOf } from '#shared';
import { appendRevocation, type LedgerEntry, type RightsDecision } from '../../intake/index.ts';
import { VentureGraph } from './graph.ts';
import { VENTURE_VERSION, VECTOR_VERSION, type Alias, type Entity, type EntityKey, type ExactResult, type Fact,
  type FeatureVector, type GraphSeed, type Identity, type Link, type MatchQuery, type MatchResult, type Source, type VentureHost,
  type Window } from './contract.ts';

export const AT = Date.UTC(2026, 11, 29);
export const YEAR_END = Date.UTC(2026, 0, 1);
export const SCOPE = 'syn-project';
export const PURPOSE = 'venture-research';
const EARLY = Date.UTC(2024, 0, 1);
const RENAME = AT - 5_000;
const day = 86_400_000;

const ref = (label: string, revision = 'syn-first', line = 1): Source => ({
  sourceKey: `syn-source-${label}`, revision, contentDigest: digestOf(['invented worksheet', label, revision]),
  locator: { kind: 'lines', first: line, last: line },
});
const window = (effectiveFrom = EARLY, effectiveTo: number | null = null, observedAt = EARLY): Window =>
  ({ effectiveFrom, effectiveTo, observedAt });
const alias = (id: string, entity: string, name: string, domain: string | null, location: string | null,
  values: FeatureVector['values'], w = window(), src = ref(id)): Alias =>
  ({ id: `syn-alias-${id}`, entity, name, domain, location, vector: { version: VECTOR_VERSION, values }, ...w, source: src });
const entity = (id: string, kind: Entity['kind'], scope = SCOPE): Entity =>
  ({ id: `syn-${id}`, kind, scope, source: ref(id), observedAt: EARLY });
const identity = (id: string, e: Entity, registry: string, key: string, w = window()): Identity =>
  ({ id: `syn-id-${id}`, entity: e.id, key: { kind: e.kind, registry, key }, ...w, source: ref(`record-${id}`),
    decision: ref(`review-${id}`), reviewedAt: w.observedAt, reviewedBy: 'syn-custodian', preparedBy: 'syn-compiler' });
const fact = (id: string, e: Entity, metric: Fact['metric'], value: Fact['value'], w = window(), revision = 'syn-first', assertion: Fact['assertion'] = 'actual'): Fact =>
  ({ id: `syn-fact-${id}`, entity: e.id, assertion, metric, value, ...w, source: ref(id, revision, 2) });
const link = (id: string, from: Entity, to: Entity, relation: Link['relation'], w = window()): Link =>
  ({ id: `syn-link-${id}`, from: from.id, to: to.id, relation, assertion: 'actual', stance: 'present', ...w, source: ref(id, 'syn-approved', 3) });
const term = (vocabulary: string, label: string): Fact['value'] => ({ kind: 'term', vocabulary, term: label });

export function fixture(): GraphSeed {
  const north = entity('company-north', 'company'), south = entity('company-south', 'company');
  const manager = entity('manager', 'manager');
  const alpha = entity('fund-alpha', 'fund'), beta = entity('fund-beta', 'fund');
  const vehicle = entity('vehicle-alpha', 'vehicle'), programme = entity('programme', 'programme');
  const market = entity('market', 'market'), advisor = entity('advisor', 'advisor'), partner = entity('partner', 'partner');
  const hidden = entity('hidden', 'company', 'syn-other-project');
  return {
    version: VENTURE_VERSION, mode: 'synthetic', entities: [north, south, manager, alpha, beta, vehicle, programme, market, advisor, partner, hidden],
    identities: [
      identity('manager', manager, 'syn-registry', 'syn-manager-key'),
      identity('alpha', alpha, 'syn-registry', 'syn-fund-alpha-key'), identity('beta', beta, 'syn-registry', 'syn-fund-beta-key'),
      identity('alpha-reused', alpha, 'syn-register-b', 'syn-reused-ref'), identity('beta-reused', beta, 'syn-register-b', 'syn-reused-ref'),
      identity('vehicle', vehicle, 'syn-registry', 'syn-vehicle-key'),
      identity('north', north, 'syn-registry', 'syn-north-key'), identity('south', south, 'syn-registry', 'syn-south-key'),
      identity('private', hidden, 'syn-registry', 'syn-hidden-key'),
    ],
    aliases: [
      alias('manager-old', manager.id, 'Netravo Management', 'netravo.invalid', 'syn-north', [5, 0, 1, 0], window(EARLY, RENAME)),
      alias('manager-current', manager.id, 'Netravo Stewardship', 'netravo.invalid', 'syn-north', [5, 0, 1, 0], window(RENAME, null, RENAME)),
      alias('alpha', alpha.id, 'Odrinel Growth', 'odrinel.invalid', 'syn-north', [4, 0, 4, 0]),
      alias('beta', beta.id, 'Odrinel Growth', 'odrinel.invalid', 'syn-north', [0, 4, 4, 0]),
      alias('vehicle', vehicle.id, 'Odrinel Growth', 'odrinel.invalid', 'syn-north', [4, 0, 4, 0]),
      alias('north', north.id, 'Ternvale North', 'ternvale.invalid', 'syn-north', [4, 2, 0, 0]),
      alias('south', south.id, 'Ternvale South', 'ternvale-south.invalid', 'syn-south', [0, 4, 0, 2]),
      alias('hidden', hidden.id, 'Ternvale North', 'ternvale.invalid', 'syn-north', [4, 2, 0, 0]),
      alias('partner', partner.id, 'Verelune Partners', 'verelune.invalid', 'syn-north', [1, 0, 0, 5]),
      alias('programme', programme.id, 'Rillpath Programme', null, 'syn-north', [0, 1, 0, 5]),
    ],
    facts: [
      fact('market-alpha', alpha, 'mandate-market', term('syn-reported-market', 'Recorded northern market'), window(EARLY, YEAR_END)),
      fact('market-beta-later', beta, 'mandate-market', term('syn-reported-market', 'Recorded southern market'), window(EARLY, YEAR_END, YEAR_END + day)),
      fact('ticket-one', alpha, 'ticket-size', { kind: 'amount', minorUnits: 150_000, currency: 'CAD' }, window(EARLY, YEAR_END), 'syn-forecast-a'),
      fact('ticket-two', alpha, 'ticket-size', { kind: 'amount', minorUnits: 200_000, currency: 'CAD' }, window(EARLY, YEAR_END), 'syn-forecast-b'),
      fact('ticket-unknown', beta, 'ticket-size', { kind: 'amount', minorUnits: null, currency: null }),
      fact('forecast', alpha, 'fund-size', { kind: 'amount', minorUnits: 300_000, currency: null }, window(YEAR_END, null), 'syn-estimate', 'estimate'),
      fact('north-focus', north, 'focus', term('syn-sector', 'Synthetic operations')),
      fact('private-focus', hidden, 'focus', term('syn-sector', 'Synthetic withheld research')),
      fact('programme-date-a', programme, 'programme-deadline', { kind: 'date', at: AT + day }),
      fact('programme-date-b', programme, 'programme-deadline', { kind: 'date', at: AT + 2 * day }),
    ],
    links: [
      link('alpha-manager', alpha, manager, 'managed-by'),
      link('beta-manager', beta, manager, 'managed-by'),
      link('vehicle-alpha', vehicle, alpha, 'vehicle-of'),
      link('programme-north', north, programme, 'participates-in'),
      link('market-south', south, market, 'operates-in'),
      link('advisor-north', advisor, north, 'affiliated-with', window(EARLY, YEAR_END)),
      link('advisor-south', advisor, south, 'affiliated-with', window(YEAR_END, null, YEAR_END)),
      link('advisor-assignment', advisor, alpha, 'advises'),
      link('partner-programme', partner, programme, 'partners-with'),
    ],
  };
}

function fixtureDecisions(seed: GraphSeed): RightsDecision[] {
  const scopes = new Map(seed.entities.map(one => [one.id, one.scope]));
  const sources = [...seed.entities.map(one => [one.scope, one.source] as const),
    ...[...seed.identities, ...seed.aliases, ...seed.facts].map(one => [scopes.get(one.entity)!, one.source] as const),
    ...seed.identities.map(one => [scopes.get(one.entity)!, one.decision] as const),
    ...seed.links.map(one => [scopes.get(one.from)!, one.source] as const)];
  return sources.flatMap(([project, source], i) => (['storage', 'indexing', 'retrieval'] as const).map(use => ({
    id: `syn-right-${i}-${use}`, sourceKey: source.sourceKey, revision: source.revision, use, verdict: 'allow', purpose: PURPOSE,
    project, evidence: ['synthetic source-review receipt'], preparedBy: 'syn-compiler', reviewer: 'syn-custodian',
    decidedAt: new Date(EARLY).toISOString(), expiresAt: new Date(AT + day).toISOString(),
  })));
}
export function fixtureWorld() {
  const seed = fixture();
  const control = { ledger: [] as LedgerEntry[], decisions: fixtureDecisions(seed), reads: 0,
    onRead: null as null | ((n: number) => void), now: AT };
  const host: VentureHost = {
    current: async () => {
      control.onRead?.(++control.reads);
      return { reader: { principal: 'syn-reader', purpose: PURPOSE, scopes: [SCOPE], lanes: ['research'] },
        ledger: control.ledger, decisions: control.decisions };
    },
  };
  const clock = { nowMs: () => control.now };
  const graph = new VentureGraph(seed, host, clock);
  const revoke = (sourceKey: string) => {
    control.ledger = appendRevocation(control.ledger, {
      sourceKey, uses: 'all', reason: 'fictional withdrawal', actor: 'syn-custodian', at: new Date(control.now).toISOString(),
    });
  };
  return { graph, host, clock, control, revoke };
}

type Probe = { key: EntityKey; name: string; domain: string | null; location: string | null; vector: FeatureVector['values']; expected: string | null; staleControl?: boolean };
const key = (kind: EntityKey['kind'], id: string, registry = 'syn-registry'): EntityKey => ({ kind, key: id, registry });
const PROBES: readonly Probe[] = [
  { key: key('manager', 'syn-manager-key'), name: 'Netravo Stewardship', domain: 'netravo.invalid', location: null, vector: [5, 0, 1, 0], expected: 'syn-manager' },
  { key: key('manager', 'syn-historical-name-only'), name: 'Netravo Management', domain: 'netravo.invalid', location: null, vector: [5, 0, 1, 0], expected: 'syn-manager', staleControl: true },
  { key: key('fund', 'syn-fund-beta-key'), name: 'Odrinel Growth', domain: 'odrinel.invalid', location: 'syn-north', vector: [0, 4, 4, 0], expected: 'syn-fund-beta' },
  { key: key('vehicle', 'syn-vehicle-key'), name: 'Odrinel Growth', domain: 'odrinel.invalid', location: 'syn-north', vector: [4, 0, 4, 0], expected: 'syn-vehicle-alpha' },
  { key: key('company', 'syn-north-key'), name: 'Ternvale Nort', domain: 'ternvale.invalid', location: null, vector: [4, 2, 0, 0], expected: 'syn-company-north' },
  { key: key('company', 'syn-no-south-key'), name: 'Factory operations entity', domain: 'ternvale-south.invalid', location: null, vector: [0, 4, 0, 2], expected: 'syn-company-south' },
  { key: key('fund', 'syn-reused-ref', 'syn-register-b'), name: 'Odrinel Growth', domain: 'odrinel.invalid', location: 'syn-north', vector: [0, 0, 4, 0], expected: null },
  { key: key('company', 'syn-hidden-key'), name: 'Ternvale North', domain: 'ternvale.invalid', location: 'syn-north', vector: [4, 2, 0, 0], expected: null },
  { key: key('company', 'syn-unrelated'), name: 'Ternvale North', domain: 'homonym.invalid', location: 'syn-other-city', vector: [4, 2, 0, 0], expected: null },
  { key: key('partner', 'syn-unregistered-partner'), name: 'Verelun Partners', domain: 'verelune.invalid', location: null, vector: [1, 0, 0, 5], expected: 'syn-partner' },
  { key: key('programme', 'syn-unregistered-programme'), name: 'Local infrastructure cohort', domain: null, location: 'syn-north', vector: [0, 1, 0, 5], expected: 'syn-programme' },
];

export async function compareMatchers() {
  const { graph } = fixtureWorld();
  const q = { scope: SCOPE, purpose: PURPOSE, effectiveAt: AT, knownAt: AT };
  const tally = () => ({ truePositive: 0, falsePositive: 0, missed: 0, unresolved: 0, ambiguous: 0, staleOutputs: 0,
    staleControls: PROBES.filter(one => one.staleControl).length, automaticMerges: 0 });
  const result = { exact: tally(), fuzzy: tally(), semantic: tally() };
  const measure = (c: Probe, answer: ExactResult | MatchResult, counts: ReturnType<typeof tally>) => {
    if (answer.state === 'conflicted' || answer.state === 'ambiguous') counts.ambiguous++;
    if (answer.state === 'unavailable') counts.unresolved++;
    const chosen = answer.state === 'matched' ? answer.entity.id : answer.state === 'candidates' ? answer.candidates[0]?.entity.id : null;
    if (chosen && chosen === c.expected) counts.truePositive++;
    else if (chosen) counts.falsePositive++;
    if (c.expected && chosen !== c.expected) counts.missed++;
    const rows = answer.state === 'matched' ? answer.identities : answer.state === 'candidates' || answer.state === 'ambiguous'
      ? answer.candidates.map(item => item.alias) : [];
    if (rows.some(row => row.effectiveFrom === null || row.effectiveFrom > AT || (row.effectiveTo !== null && row.effectiveTo <= AT))) counts.staleOutputs++;
  };
  for (const c of PROBES) {
    measure(c, await graph.resolveExact({ ...q, key: c.key }), result.exact);
    for (const method of ['fuzzy', 'semantic'] as const satisfies readonly MatchQuery['method'][]) {
      measure(c, await graph.candidates({ ...q, kind: c.key.kind, name: c.name, domain: c.domain, location: c.location,
        vector: { version: VECTOR_VERSION, values: c.vector }, method }), result[method]);
    }
  }
  const metrics = (counts: ReturnType<typeof tally>) => ({ ...counts, cases: PROBES.length,
    precision: counts.truePositive + counts.falsePositive ? counts.truePositive / (counts.truePositive + counts.falsePositive) : null,
    recall: counts.truePositive / (counts.truePositive + counts.missed), ambiguityRate: counts.ambiguous / PROBES.length, staleRate: counts.staleOutputs / PROBES.length });
  return { synthetic: true, labels: 'author-reviewed-fixtures', semanticProxy: VECTOR_VERSION, exact: metrics(result.exact), fuzzy: metrics(result.fuzzy), semantic: metrics(result.semantic) };
}
