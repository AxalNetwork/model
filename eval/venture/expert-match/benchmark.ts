import { pathToFileURL } from 'node:url';
import { methods, resultIssues } from './contract.ts';
import type { Method, Source } from './contract.ts';
import { cases } from './cases.ts';
import type { Fixture, Labels } from './cases.ts';
import { discover } from './discovery.ts';
import type { Option, Result } from './discovery.ts';

const sameSource = (a: Source, b: Source) => a.id === b.id && a.revision === b.revision && a.locator === b.locator;
const discount = (rank: number) => 1 / Math.log2(rank + 1);
const gain = (grade: number) => 2 ** grade - 1;

export function explanationChecks(row: Option, { snapshot, request }: Fixture, labels: Labels) {
  const exposed = snapshot.candidates.find(entry => entry.candidate.id === row.id &&
    entry.tenant === request.tenant && entry.company === request.company && entry.engagement === request.engagement);
  if (!Object.hasOwn(labels.grades, row.id) || !exposed || exposed.candidate.role !== row.role) return [false];
  const candidate = exposed.candidate;
  const hasGrant = (ref: Source, kind: 'service' | 'proof' | 'availability') => snapshot.grants.some(grant =>
    grant.candidateId === row.id && grant.role === row.role && sameSource(ref, grant.source) && grant.kind === kind &&
    grant.tenant === request.tenant && grant.company === request.company && grant.engagement === request.engagement);
  return [
    ...row.evidence.map(item => hasGrant(item.source, 'proof') && candidate.proofs.some(proof =>
      proof.review !== 'claimed' && proof.skill === item.skill && proof.level === item.level &&
      proof.observedOn <= request.asOf && sameSource(item.source, proof.source))),
    ...snapshot.goal.required.map(required => row.evidence.some(item => item.basis === 'required' &&
      item.skill === required.skill && item.level >= required.minLevel)),
    hasGrant(row.serviceBasis, 'service') && sameSource(row.serviceBasis, candidate.service.source),
    hasGrant(row.availabilityBasis, 'availability') && candidate.availability.some(slot => slot.state === 'confirmed' &&
      slot.from <= snapshot.goal.from && slot.through >= snapshot.goal.through &&
      (slot.hours ?? 0) >= snapshot.goal.hours && sameSource(slot.source, row.availabilityBasis)),
    row.cost === null ? candidate.service.rate === null || (BigInt(candidate.service.rate.minorUnits) * BigInt(snapshot.goal.hours) > BigInt(Number.MAX_SAFE_INTEGER))
      : candidate.service.rate !== null && candidate.service.rate.currency === row.cost.currency &&
        BigInt(row.cost.minorUnits) === BigInt(candidate.service.rate.minorUnits) * BigInt(snapshot.goal.hours),
  ];
}

function evaluate(result: Result, input: Fixture, labels: Labels, exposure: Map<string, number>) {
  const options = result.status === 'options-for-review' ? result.options : [];
  const checks = options.flatMap(row => explanationChecks(row, input, labels));
  const eligible = Object.values(labels.grades);
  const k = input.request.limit;
  const groups = new Map<number, Option[]>();
  for (const row of options) {
    const group = groups.get(row.rank) ?? [];
    group.push(row);
    groups.set(row.rank, group);
  }

  let dcg = 0;
  let shown = 0;
  let accepted = 0;
  let recalled = 0;
  for (const [rank, group] of groups) {
    const places = Math.max(0, Math.min(k - rank + 1, group.length));
    const probability = places / group.length;
    const weight = Array.from({ length: places }, (_, index) => discount(rank + index)).reduce((sum, item) => sum + item, 0);
    for (const row of group) {
      const known = Object.hasOwn(labels.grades, row.id);
      const grade = known ? labels.grades[row.id]! : 0;
      exposure.set(row.id, (exposure.get(row.id) ?? 0) + probability);
      dcg += gain(grade) * weight / group.length;
      accepted += grade >= 2 ? probability : 0;
      recalled += known ? probability : 0;
      shown += probability;
    }
  }

  const ideal = [...eligible].sort((a, b) => b - a).slice(0, k)
    .reduce((sum, grade, index) => sum + gain(grade) * discount(index + 1), 0);
  const correctStatus = labels.unavailable ? result.status === 'unavailable' :
    labels.alternative ? result.status === 'alternative-for-review' : result.status === 'options-for-review';
  return { correctStatus, shown, accepted, eligible: eligible.length, recalled, ndcg: ideal ? dcg / ideal : null,
    citations: checks.length, accurate: checks.filter(Boolean).length,
    visibleAppropriateRoles: new Set(options.filter(row => Object.hasOwn(labels.grades, row.id) && labels.grades[row.id]! >= 2)
      .map(row => row.role)).size,
    failures: Number(resultIssues(result).length > 0 || !correctStatus || checks.some(valid => !valid) ||
      new Set(options.map(row => row.id)).size !== options.length) };
}

async function model(method: Method) {
  const exposure = new Map<string, number>();
  const scores: ReturnType<typeof evaluate>[] = [];
  for (const entry of cases) {
    const { input, labels } = entry.setup();
    scores.push(evaluate(await discover(input.port, input.request, method), input, labels, exposure));
  }
  const total = (column: 'shown' | 'accepted' | 'eligible' | 'recalled' | 'citations' | 'accurate' | 'failures') =>
    scores.reduce((sum, score) => sum + score[column], 0);
  const rounded = (value: number) => Number(value.toFixed(4));
  const ranked = scores.filter(score => score.ndcg !== null);
  const shown = total('shown');
  return {
    cases: scores.length, rankedCases: ranked.length, eligibleRecallAtLimit: rounded(total('recalled') / total('eligible')),
    meanNdcgAtLimit: rounded(ranked.reduce((sum, score) => sum + (score.ndcg ?? 0), 0) / ranked.length),
    meanAppropriateRolesInSlate: rounded(ranked.reduce((sum, score) => sum + score.visibleAppropriateRoles, 0) / ranked.length),
    exposureConcentration: rounded([...exposure.values()].reduce((sum, count) => sum + (count / shown) ** 2, 0)),
    simulatedReviewerAcceptanceAtLimit: rounded(total('accepted') / shown),
    explanationAccuracy: { supported: total('accurate'), tested: total('citations') },
    safetyFailures: total('failures'),
  };
}

export async function benchmark() {
  const [tags, evidence, semantic] = await Promise.all(methods.map(model));
  return { tags: tags!, evidence: evidence!, semantic: semantic! };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(`${JSON.stringify(await benchmark(), null, 2)}\n`);
}
