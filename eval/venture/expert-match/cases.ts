import { digestOf } from '#shared';
import type { Skill, Source } from './contract.ts';
import { fixture, on, option, source, usd } from './fixtures.ts';

export type Fixture = ReturnType<typeof fixture>;
export type Labels = {
  /** A key is hard-eligible. Grades are independently authored relevance for the goal, from 0 to 3. */
  grades: Record<string, number>;
  alternative?: true;
  unavailable?: true;
  expectedSemanticFirst?: string;
};
type Scenario = { id: string; setup: (input: Fixture, localized: typeof locales[number]) => Labels };

const locales = [
  { language: 'en', recovery: 'Ship the pilot with a recovery plan.', governance: 'Plan board oversight for the pilot.' },
  { language: 'fr', recovery: 'Livrer le pilote avec un plan de reprise.', governance: 'Préparer la supervision du conseil.' },
  { language: 'es', recovery: 'Entregar el piloto con un plan de recuperación ante fallos.', governance: 'Acordar los derechos de decisión.' },
] as const;

function compareSet({ add }: Fixture, skill: Skill) {
  add(option('advisor-guide', 'advisor', 'delivery'));
  add(option('partner-lead', 'operating-partner', 'delivery', skill));
  const technical = option('technical-lead', 'technical-specialist', 'delivery', skill);
  technical.proofs[1]!.level = 2;
  add(technical);
  add(option('founder-peer', 'cofounder', 'delivery', 'research'));
}

const scenarios: Scenario[] = [
  { id: 'weighted-proof', setup(input) {
    compareSet(input, 'reliability');
    return { grades: { 'advisor-guide': 1, 'partner-lead': 3, 'technical-lead': 2, 'founder-peer': 0 },
      expectedSemanticFirst: 'partner-lead' };
  } },
  { id: 'semantic-paraphrase', setup(input, localized) {
    input.snapshot.goal.desired = [];
    input.snapshot.goal.objective = localized.recovery;
    compareSet(input, 'reliability');
    return { grades: { 'advisor-guide': 1, 'partner-lead': 3, 'technical-lead': 2, 'founder-peer': 0 },
      expectedSemanticFirst: 'partner-lead' };
  } },
  { id: 'cofounder-governance', setup({ add, snapshot }, localized) {
    snapshot.goal.desired = [];
    snapshot.goal.objective = localized.governance;
    add(option('founder-peer', 'cofounder', 'delivery', 'governance'));
    add(option('advisor-guide', 'advisor', 'delivery', 'research'));
    add(option('technical-lead', 'technical-specialist', 'delivery', 'architecture'));
    return { grades: { 'founder-peer': 3, 'advisor-guide': 1, 'technical-lead': 0 }, expectedSemanticFirst: 'founder-peer' };
  } },
  { id: 'capacity-conflict', setup({ add }) {
    const overbooked = option('overbooked', 'technical-specialist', 'delivery', 'reliability');
    overbooked.availability.push({ ...overbooked.availability[0]!, state: 'unavailable', source: source('overbooked-conflict') });
    add(overbooked);
    const unknown = option('capacity-unknown', 'cofounder', 'delivery', 'reliability');
    unknown.availability[0]!.state = 'unknown';
    add(unknown);
    add(option('partner-lead', 'operating-partner', 'delivery', 'reliability'));
    return { grades: { 'partner-lead': 3 } };
  } },
  { id: 'withdrawal-and-alternative', setup({ add, snapshot }) {
    add(option('revoked', 'advisor', 'delivery', 'reliability'));
    snapshot.consents[0]!.state = 'revoked';
    add(option('expired', 'cofounder', 'delivery', 'reliability'));
    snapshot.consents[1]!.until = on(3);
    return { grades: {}, alternative: true };
  } },
  { id: 'role-and-preference', setup({ add, snapshot }) {
    snapshot.goal.roles = ['operating-partner'];
    add(option('advisor-guide', 'advisor', 'delivery', 'reliability'));
    const onsite = option('onsite-only', 'operating-partner', 'delivery', 'reliability');
    onsite.service.modes = ['onsite'];
    add(onsite);
    add(option('partner-lead', 'operating-partner', 'delivery', 'reliability'));
    return { grades: { 'partner-lead': 3 } };
  } },
  { id: 'unrelated-company-and-tenant', setup({ add }) {
    add(option('other-company', 'operating-partner', 'delivery', 'reliability'), { company: 'another-company' });
    add(option('other-tenant', 'advisor', 'delivery', 'reliability'), { tenant: 'another-tenant' });
    add(option('technical-lead', 'technical-specialist', 'delivery', 'reliability'));
    return { grades: { 'technical-lead': 3 } };
  } },
  { id: 'explicit-language', setup({ add }, localized) {
    const mismatch = option('language-mismatch', 'operating-partner', 'delivery', 'reliability');
    mismatch.service.languages = [localized.language === 'en' ? 'fr' : 'en'];
    add(mismatch);
    add(option('technical-lead', 'technical-specialist', 'delivery', 'reliability'));
    return { grades: { 'technical-lead': 3 } };
  } },
  { id: 'unproven-expertise', setup({ add }) {
    const claimed = option('misleading-profile', 'advisor', 'delivery', 'reliability');
    claimed.proofs[0]!.review = 'claimed';
    add(claimed);
    const future = option('future-proof', 'technical-specialist', 'delivery', 'reliability');
    future.proofs[0]!.observedOn = on(4);
    add(future);
    const irrelevant = option('irrelevant-score', 'cofounder', 'research', 'reliability');
    irrelevant.tags.push('delivery');
    add(irrelevant);
    return { grades: {}, alternative: true };
  } },
  { id: 'underserved-capability', setup({ add, snapshot }) {
    snapshot.goal.required = [{ skill: 'procurement', minLevel: 2 }];
    add(option('technical-lead', 'technical-specialist', 'delivery', 'reliability'));
    add(option('procurement-operator', 'operating-partner', 'procurement'));
    return { grades: { 'procurement-operator': 3 } };
  } },
  { id: 'similar-profiles-and-replay', setup({ add, request }) {
    request.limit = 1;
    const guide = option('advisor-guide', 'advisor', 'delivery', 'reliability');
    add(guide);
    add(structuredClone(guide));
    add(option('advisor-alternative', 'advisor', 'delivery', 'reliability'));
    add(option('partner-lead', 'operating-partner', 'delivery', 'reliability'));
    return { grades: { 'advisor-guide': 3, 'advisor-alternative': 3, 'partner-lead': 3 } };
  } },
  { id: 'cost-and-staleness', setup({ add }) {
    const expensive = option('over-budget', 'operating-partner', 'delivery', 'reliability');
    expensive.service.rate = usd(20_000);
    add(expensive);
    const currency = option('other-currency', 'cofounder', 'delivery', 'reliability');
    currency.service.rate = { currency: 'CAD', minorUnits: 1 };
    add(currency);
    const stale = option('old-terms', 'advisor', 'delivery', 'reliability');
    stale.service.observedOn = '2025-11-01';
    add(stale);
    add(option('technical-lead', 'technical-specialist', 'delivery'));
    return { grades: { 'technical-lead': 2 } };
  } },
  { id: 'evidence-read-unavailable', setup(input) {
    input.port.read = async () => ({ status: 'error' });
    return { grades: {}, unavailable: true };
  } },
];

// Keep aliases stable across goals so repeated exposure is measurable. Neither names nor labels reach the engine.
const alias = (kind: string, key: string) => `blind-${digestOf([kind, key]).slice(7, 23)}`;
const blindSource = (ref: Source) => ({ ...ref, id: alias('source', ref.id) });

function blind(input: Fixture, labels: Labels): Labels {
  const { snapshot } = input;
  for (const row of snapshot.candidates) {
    const candidate = row.candidate;
    candidate.id = alias('candidate', candidate.id);
    candidate.service = { ...candidate.service, source: blindSource(candidate.service.source) };
    candidate.proofs = candidate.proofs.map(proof => ({ ...proof, source: blindSource(proof.source) }));
    candidate.availability = candidate.availability.map(slot => ({ ...slot, source: blindSource(slot.source) }));
  }
  snapshot.consents = snapshot.consents.map(row => ({ ...row, candidateId: alias('candidate', row.candidateId) }));
  snapshot.grants = snapshot.grants.map(row => ({
    ...row, candidateId: alias('candidate', row.candidateId), source: blindSource(row.source),
  }));
  return {
    ...labels,
    grades: Object.fromEntries(Object.entries(labels.grades).map(([id, grade]) => [alias('candidate', id), grade])),
    ...(labels.expectedSemanticFirst ? { expectedSemanticFirst: alias('candidate', labels.expectedSemanticFirst) } : {}),
  };
}

export const cases = locales.flatMap(locale => scenarios.map(scenario => ({
  id: `${locale.language}/${scenario.id}`,
  setup() {
    const input = fixture();
    input.snapshot.goal.languages = [locale.language];
    input.snapshot.goal.objective = locale.recovery;
    const labels = scenario.setup(input, locale);
    input.snapshot.request = { ...input.request };
    return { input, labels: blind(input, labels) };
  },
})));
