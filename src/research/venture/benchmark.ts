import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { compareMatchers, fixtureWorld, AT, PURPOSE, SCOPE } from './fixtures.ts';
import { VECTOR_VERSION, type EntityKey, type ExactResult, type MatchQuery, type MatchResult, type Window } from './index.ts';
import { CHANGE, scaledNetwork } from './network-fixture.ts';

const cohorts = Number(process.argv[2] ?? 64);
const seed = scaledNetwork(cohorts);
const { graph, revoke } = fixtureWorld(seed);
const context = { scope: SCOPE, purpose: PURPOSE, effectiveAt: AT, knownAt: AT };
const key = (kind: EntityKey['kind'], key: string): EntityKey => ({ kind, key, registry: 'syn-exercise-registry' });
const exact = (k: EntityKey) => graph.resolveExact({ ...context, key: k });
const checked = (result: ExactResult) => result.state === 'matched' ? result.entity.id : null;

type Trial = { key: EntityKey; expected: string | null; input: Omit<MatchQuery, keyof typeof context | 'method'> };
const group = (i: number, kind: 'fund' | 'vehicle', expected: string): Trial => ({
  key: key(kind, expected), expected,
  input: { kind, name: `Latticeglass Seed ${i}`, domain: `syndicate-${i}.invalid`, location: null,
    vector: { version: VECTOR_VERSION, values: kind === 'vehicle' ? [5, 1, 0, 0] : [0, 1, 5, 0] } },
});
const sample = Math.min(cohorts, 8);
const trials: Trial[] = [];
for (let i = 0; i < sample; i++) {
  trials.push(group(i, 'fund', `syn-cohort-${i}-b`), group(i, 'vehicle', `syn-cohort-${i}-parallel`));
}
trials.push({
  key: key('operating-partner', 'syn-operating-steward'), expected: 'syn-operating-steward',
  input: { kind: 'operating-partner', name: 'Fictional Scale Steward', domain: null, location: 'syn-south',
    vector: { version: VECTOR_VERSION, values: [4, 0, 0, 2] } },
}, {
  key: key('fund', 'syn-unlisted-fund'), expected: null,
  input: { kind: 'fund', name: 'Latticeglass Seed 0', domain: 'other-syndicate.invalid', location: null,
    vector: { version: VECTOR_VERSION, values: [0, 1, 5, 0] } },
});

const tally = () => ({ truePositive: 0, falsePositive: 0, missed: 0, ambiguous: 0, staleResults: 0 });
const tallies = { exact: tally(), fuzzy: tally(), semantic: tally() };
const stale = (w: Window) => w.observedAt > context.knownAt || w.effectiveFrom === null || w.effectiveFrom > context.effectiveAt
  || (w.effectiveTo !== null && w.effectiveTo <= context.effectiveAt);
function mark(answer: MatchResult | ExactResult, trial: Trial, count: ReturnType<typeof tally>) {
  let choice: string | null = null, rows: Window[] = [];
  if (answer.state === 'matched') {
    choice = answer.entity.id;
    rows = [...answer.identities, ...answer.entity.aliases];
  } else if (answer.state === 'candidates' || answer.state === 'ambiguous') {
    if (answer.state === 'candidates') choice = answer.candidates[0]!.entity.id;
    rows = answer.candidates.flatMap(c => [c.alias, ...c.entity.aliases]);
  }
  if (answer.state === 'ambiguous' || answer.state === 'conflicted') count.ambiguous++;
  if (choice && choice === trial.expected) count.truePositive++;
  if (choice && choice !== trial.expected) count.falsePositive++;
  if (trial.expected && choice !== trial.expected) count.missed++;
  if (rows.some(stale)) count.staleResults++;
}
let incorrectMerges = 0;
for (let i = 0; i < sample; i++) {
  const a = `syn-cohort-${i}-a`, b = `syn-cohort-${i}-b`;
  // Actually exercise both reviewed identities after issuing the highest-score homonym query.
  await graph.candidates({ ...context, ...group(i, 'fund', b).input, method: 'fuzzy' });
  if (checked(await exact(key('fund', a))) !== a || checked(await exact(key('fund', b))) !== b) incorrectMerges++;
}
for (const trial of trials) {
  mark(await exact(trial.key), trial, tallies.exact);
  for (const method of ['fuzzy', 'semantic'] as const) {
    mark(await graph.candidates({ ...context, ...trial.input, method }), trial, tallies[method]);
  }
}

const hidden = await graph.snapshot({ ...context, entity: 'syn-hidden' });
assert.deepEqual(hidden, { state: 'unavailable' });
const expired = await graph.links({ ...context, entity: 'syn-cohort-0-b', relation: 'holds-mandate', direction: 'out' });
assert.deepEqual(expired, { state: 'unknown' });
const historical = await graph.links({ ...context, effectiveAt: CHANGE - 1, entity: 'syn-cohort-0-b', relation: 'holds-mandate', direction: 'out' });
assert.equal(historical.state, 'recorded');
let revokedResults = 0;
revoke('syn-network-identity-syn-cohort-0-b');
if ((await exact(key('fund', 'syn-cohort-0-b'))).state !== 'unavailable') revokedResults++;

async function timing(query: (i: number) => Promise<{ state: string }>) {
  await query(0);
  const values: number[] = [];
  for (let n = 0; n < 24; n++) {
    const start = performance.now(), result = await query(n);
    values.push(performance.now() - start);
    assert.ok(['found', 'matched', 'ambiguous'].includes(result.state), result.state);
  }
  values.sort((a, b) => a - b);
  const quantile = (p: number) => Number(values[Math.ceil(values.length * p) - 1]!.toFixed(3));
  return { queries: values.length, p50Ms: quantile(0.5), p95Ms: quantile(0.95) };
}
const measurements = {
  exact: await timing(i => exact(key('fund', `syn-cohort-${i % cohorts}-a`))),
  fuzzy: await timing(i => graph.candidates({ ...context, ...group(i % cohorts, 'fund', '').input, method: 'fuzzy' })),
  snapshot: await timing(i => graph.snapshot({ ...context, entity: `syn-cohort-${i % cohorts}-a` })),
  explain: await timing(i => graph.explain({ ...context, from: `syn-cohort-${i % cohorts}-a`, to: `syn-cohort-${i % cohorts}-b`, relations: ['managed-by'], maxHops: 2, limit: 5 })),
  discover: await timing(() => graph.discover({ ...context, kind: 'fund', limit: 10, mandate: {
    stage: { vocabulary: 'syn-stage', term: 'seed' }, market: { vocabulary: 'syn-market', term: 'northern' },
    ticket: { currency: 'CAD', atLeast: 30_000, atMost: 70_000 },
  } })),
};

const rates = (t: ReturnType<typeof tally>) => ({
  ...t, precision: t.truePositive + t.falsePositive ? t.truePositive / (t.truePositive + t.falsePositive) : null,
  recall: t.truePositive / (t.truePositive + t.missed), staleRate: t.staleResults / trials.length,
});
assert.equal(incorrectMerges, 0);
assert.equal(revokedResults, 0);
console.log(JSON.stringify({ dataset: 'synthetic venture network', cohorts, entities: seed.entities.length, links: seed.links.length,
  labels: 'author-labelled', semanticProxy: VECTOR_VERSION, cases: trials.length, resolution: {
    exact: rates(tallies.exact), fuzzy: rates(tallies.fuzzy), semantic: rates(tallies.semantic),
  }, homonymPairsChecked: sample, incorrectMerges, revokedResults, measurements, referenceReplay: await compareMatchers(),
}, null, 2));
