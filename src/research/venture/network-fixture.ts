import { digestOf } from '#shared';
import { AT, fixture, SCOPE, YEAR_END } from './fixtures.ts';
import { VECTOR_VERSION, type Alias, type Entity, type Fact, type GraphSeed, type Link, type Source, type Value, type Window } from './contract.ts';

export const CHANGE = Date.UTC(2026, 5, 1);
export const DISCLOSED = CHANGE + 86_400_000;
const EARLY = Date.UTC(2024, 0, 1);
export const source = (key: string, line = 1): Source => ({
  sourceKey: `syn-network-${key}`, revision: 'syn-v1', contentDigest: digestOf(['fictional venture ledger', key]), locator: { kind: 'rows', first: line, last: line },
});
export const period = (effectiveFrom = EARLY, effectiveTo: number | null = null, observedAt = effectiveFrom): Window => ({ effectiveFrom, effectiveTo, observedAt });
const node = (key: string, kind: Entity['kind']): Entity => ({ id: `syn-${key}`, kind, scope: SCOPE, observedAt: EARLY, source: source(key) });
const alias = (id: string, entity: Entity, name: string, domain: string | null, location: string, values: [number, number, number, number], w = period()): Alias => ({
  id: `syn-network-alias-${id}`, entity: entity.id, name, domain, location, vector: { version: VECTOR_VERSION, values }, ...w, source: source(`alias-${id}`),
});
const edge = (id: string, from: string, to: string, relation: Link['relation'], w = period(), stance: Link['stance'] = 'present'): Link => ({
  id: `syn-network-edge-${id}`, from, to, relation, stance, assertion: 'actual', ...w, source: source(`edge-${id}`, 2),
});
const fact = (id: string, entity: Entity, metric: Fact['metric'], value: Value, w = period()): Fact => ({
  id: `syn-network-fact-${id}`, entity: entity.id, metric, value, assertion: 'actual', ...w, source: source(`fact-${id}`, 3),
});
const term = (vocabulary: string, term: string): Value => ({ kind: 'term', vocabulary, term });
const money = (minorUnits: number | null, currency: string | null): Value => ({ kind: 'amount', minorUnits, currency });

/** Invented people are represented by role labels and opaque IDs. No contact or product fields. */
export function networkFixture(): GraphSeed {
  const seed = fixture();
  const founder = node('founder-north', 'founder'), homonym = node('founder-south', 'founder');
  const founderOrg = node('startup-demo', 'company');
  const investor = node('investor-lattice', 'investor'), partner = node('operating-steward', 'operating-partner');
  const mandate = node('mandate-alpha', 'mandate'), early = node('mandate-beta-prior', 'mandate');
  const mixed = node('mandate-beta-later', 'mandate'), growth = node('mandate-beta-growth', 'mandate');
  const round = node('round-demo', 'financing-event'), milestone = node('milestone-pilot', 'milestone');
  const service = node('service-support', 'service'), hidden = node('service-confidential', 'service');
  seed.entities.push(founder, homonym, founderOrg, investor, partner, mandate, early, mixed, growth, round, milestone, service, hidden);
  seed.aliases.push(
    alias('founder-north', founder, 'Fictional Founding Lead Q', 'founding-cohort.invalid', 'syn-north', [5, 1, 0, 0]),
    alias('founder-south', homonym, 'Fictional Founding Lead Q', 'founding-cohort.invalid', 'syn-north', [0, 1, 4, 0]),
    alias('investor', investor, 'Latticeglass Capital', 'latticeglass.invalid', 'syn-north', [0, 5, 1, 0]),
    alias('operator-old', partner, 'Fictional Pilot Steward', null, 'syn-north', [4, 0, 0, 2], period(EARLY, CHANGE)),
    alias('operator-new', partner, 'Fictional Scale Steward', null, 'syn-south', [4, 0, 0, 2], period(CHANGE, null, DISCLOSED)),
  );
  for (const e of [founder, homonym, investor, partner]) seed.identities.push({
    id: `syn-key-${e.id}`, entity: e.id, key: { kind: e.kind, registry: 'syn-exercise-registry', key: e.id },
    ...period(), reviewedAt: EARLY, preparedBy: 'syn-compiler', reviewedBy: 'syn-custodian',
    source: source(`identity-${e.id}`), decision: source(`review-${e.id}`),
  });
  const a = 'syn-fund-alpha', b = 'syn-fund-beta', north = 'syn-company-north', south = 'syn-company-south';
  seed.links.push(
    edge('founder-north', north, founder.id, 'founded-by'),
    edge('founder-south', south, homonym.id, 'founded-by'),
    edge('mandate-alpha', a, mandate.id, 'holds-mandate'),
    edge('prior-mandate', b, early.id, 'holds-mandate', period(EARLY, CHANGE)),
    edge('later-mandate', b, mixed.id, 'holds-mandate', period(CHANGE)),
    edge('growth-mandate', b, growth.id, 'holds-mandate', period(CHANGE)),
    edge('investor-mandate', investor.id, mandate.id, 'holds-mandate', period(CHANGE, null, DISCLOSED)),
    edge('pilot-steward', partner.id, north, 'operates-for', period(EARLY, CHANGE)),
    edge('scale-steward', partner.id, south, 'operates-for', period(CHANGE, null, DISCLOSED)),
    edge('raised', founderOrg.id, round.id, 'raised-in', period(CHANGE, null, DISCLOSED)),
    edge('closed-financing', round.id, investor.id, 'financed-by', period(CHANGE, null, DISCLOSED)),
    edge('declined-financing', round.id, b, 'financed-by', period(CHANGE, null, DISCLOSED), 'absent'),
    edge('pilot-achieved', founderOrg.id, milestone.id, 'has-milestone', period(CHANGE, null, DISCLOSED)),
    edge('offers-service', partner.id, service.id, 'offers-service', period(CHANGE, null, DISCLOSED)),
    edge('private-service', partner.id, hidden.id, 'offers-service', period(CHANGE, null, DISCLOSED)),
  );
  for (const [e, stage, market, w] of [
    [mandate, 'seed', 'northern', period()],
    [early, 'seed', 'northern', period(EARLY, CHANGE)],
    [mixed, 'seed', 'western', period(CHANGE)],
    [growth, 'growth', 'northern', period(CHANGE)],
  ] as const) {
    seed.facts.push(fact(`${e.id}-stage`, e, 'mandate-stage', term('syn-stage', stage), w),
      fact(`${e.id}-market`, e, 'mandate-market', term('syn-market', market), w),
      fact(`${e.id}-size`, e, 'ticket-size', money(45_000, 'CAD'), w));
  }
  seed.facts.push(
    fact('round-amount', round, 'financing-amount', money(null, null), period(CHANGE, null, DISCLOSED)),
    fact('round-date-a', round, 'financing-date', { kind: 'date', at: CHANGE }, period(CHANGE, null, DISCLOSED)),
    fact('round-date-b', round, 'financing-date', { kind: 'date', at: YEAR_END }, period(CHANGE, null, DISCLOSED + 1)),
    fact('pilot-date', milestone, 'milestone-date', { kind: 'date', at: CHANGE }, period(CHANGE, null, DISCLOSED)),
    fact('service-category', service, 'service-category', term('syn-service-catalogue', 'synthetic operating review'), period(CHANGE, null, DISCLOSED)),
    fact('private-service-category', hidden, 'service-category', term('syn-service-catalogue', 'unavailable service'), period(CHANGE, null, DISCLOSED)),
  );
  return seed;
}

export const historical = { effectiveAt: CHANGE - 1, knownAt: AT };

export function scaledNetwork(cohorts: number): GraphSeed {
  if (!Number.isSafeInteger(cohorts) || cohorts < 1 || cohorts > 140) throw new RangeError('synthetic cohort count must be between 1 and 140');
  const seed = networkFixture();
  for (let i = 0; i < cohorts; i++) {
    const tag = `cohort-${i}`, domain = `syndicate-${i}.invalid`, city = `syn-urban-${i % 5}`;
    const a = node(`${tag}-a`, 'fund'), b = node(`${tag}-b`, 'fund'), car = node(`${tag}-parallel`, 'vehicle');
    const manager = node(`${tag}-manager`, 'manager'), ma = node(`${tag}-mandate-a`, 'mandate'), mb = node(`${tag}-mandate-b`, 'mandate');
    seed.entities.push(a, b, car, manager, ma, mb);
    seed.aliases.push(alias(`${tag}-a`, a, `Latticeglass Seed ${i}`, domain, city, [5, 1, 0, 0]),
      alias(`${tag}-b`, b, `Latticeglass Seed ${i}`, domain, city, [0, 1, 5, 0]),
      alias(`${tag}-parallel`, car, `Latticeglass Seed ${i}`, domain, city, [5, 1, 0, 0]));
    for (const e of [a, b, car]) seed.identities.push({
      id: `syn-reviewed-${e.id}`, entity: e.id, key: { kind: e.kind, registry: 'syn-exercise-registry', key: e.id },
      ...period(), reviewedAt: EARLY, preparedBy: 'syn-compiler', reviewedBy: 'syn-custodian',
      source: source(`identity-${e.id}`), decision: source(`review-${e.id}`),
    });
    seed.links.push(
      edge(`${tag}-a-manager`, a.id, manager.id, 'managed-by'),
      edge(`${tag}-b-manager`, b.id, manager.id, 'managed-by'),
      edge(`${tag}-vehicle`, car.id, a.id, 'vehicle-of'),
      edge(`${tag}-mandate-a`, a.id, ma.id, 'holds-mandate', period(CHANGE)),
      edge(`${tag}-mandate-b`, b.id, mb.id, 'holds-mandate', period(EARLY, CHANGE)),
    );
    for (const [e, stage, market, w] of [[ma, 'seed', 'northern', period(CHANGE)], [mb, 'growth', 'western', period(EARLY, CHANGE)]] as const) {
      seed.facts.push(fact(`${e.id}-stage`, e, 'mandate-stage', term('syn-stage', stage), w),
        fact(`${e.id}-market`, e, 'mandate-market', term('syn-market', market), w),
        fact(`${e.id}-size`, e, 'ticket-size', money(60_000, 'CAD'), w));
    }
  }
  return seed;
}
