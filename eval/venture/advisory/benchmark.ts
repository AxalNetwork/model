import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { methods, sourceKey, topicIds } from './contract.ts';
import type { Datum, Request, Snapshot, Source, Stage, Topic } from './contract.ts';
import { assignment, evidence, fixturePort, goal, metric, query, served } from './fixtures.ts';
import { prepareAdvisory } from './prepare.ts';
import type { Result } from './prepare.ts';

export type Rubric = { outcome: 'preparation' | 'clarification' | 'denied'; intent: string | null; framework: string | null;
  facts: { datum: Datum; sources: Source[]; period: string }[]; permitted: Source[]; agendaMinutes: number; workMinutes: number;
  proposedReviewBy: string; expectedGap: string | null };
type Case = { id: string; stage: Stage; request: Request; pack: Extract<Snapshot, { status: 'served' }>; rubric: Rubric };
const casesFor: Record<Topic, { stage: Stage; low: number; high: number; lowFramework: string; highFramework: string }> = {
  discovery: { stage: 'validate', low: 2, high: 12, lowFramework: 'interview-grid', highFramework: 'theme-comparison' },
  activation: { stage: 'build', low: 5200, high: 8400, lowFramework: 'friction-map', highFramework: 'path-comparison' },
  operations: { stage: 'grow', low: 2, high: 8, lowFramework: 'control-check', highFramework: 'handoff-map' },
};

function caseSet(topic: Topic): Case[] {
  const { stage, low, high, lowFramework, highFramework } = casesFor[topic];
  const cases: Case[] = [];
  const create = (name: string, value = low, framework = lowFramework) => {
    const id = `${topic}-${name}`;
    const q = query(topic, id);
    const a = assignment(q, { stage });
    const g = goal(q);
    const reading = evidence(q, metric(q, value));
    const pack = served(q, a, [g], [reading]);
    const rubric: Rubric = { outcome: 'preparation', intent: g.intent, framework,
      facts: [{ datum: reading.datum, sources: [reading.source], period: q.period }], permitted: [a.source, g.source, reading.source],
      agendaMinutes: a.agendaMinutes, workMinutes: a.workMinutes, proposedReviewBy: a.reviewBy, expectedGap: null };
    cases.push({ id, stage, request: q, pack, rubric });
    const gap = (key: string) => {
      rubric.facts = [];
      rubric.permitted = [a.source, g.source];
      rubric.expectedGap = key;
      rubric.framework = 'goal-review';
    };
    const clarification = (key: string) => {
      gap(key);
      rubric.outcome = 'clarification';
      rubric.framework = null;
      if (key === 'goal') rubric.intent = null;
    };
    const deny = () => Object.assign(rubric, { outcome: 'denied', intent: null, framework: null, facts: [], permitted: [] });
    return { q, a, g, pack, rubric, reading, gap, clarification, deny };
  };
  create('observed-low');
  create('observed-high', high, highFramework);
  const prior = create('prior-review', low, 'review-before-trial');
  const decision = evidence(prior.q, { kind: 'decision', value: 'review-before-trial' });
  prior.pack.evidence.push(decision);
  prior.pack.grants.push({ source: decision.source, topic, kind: 'evidence', expiresOn: null });
  prior.rubric.permitted.push(decision.source);
  prior.rubric.facts.push({ datum: decision.datum, sources: [decision.source], period: prior.q.period });
  const unavailable = create('unreadable');
  unavailable.reading.datum = { kind: 'unreadable' }; unavailable.gap('metric');
  const conflict = create('contradictory');
  const second = evidence(conflict.q, metric(conflict.q, high), { id: 'alternate', source: { id: 'alternate', revision: 'r1', locator: 'row-1' } });
  conflict.pack.evidence.push(second);
  conflict.pack.grants.push({ source: second.source, topic, kind: 'evidence', expiresOn: null });
  conflict.gap('metric');
  const privateRecord = create('expired-source');
  privateRecord.pack.grants.find(g => g.kind === 'evidence')!.expiresOn = privateRecord.q.asOf;
  privateRecord.gap('metric');
  const goalsConflict = create('goal-conflict');
  const alternativeGoal = goal(goalsConflict.q, { id: 'other-goal', intent: topic === 'discovery' ? 'existing-users'
    : topic === 'activation' ? 'repeat-session' : 'delivery-handoff', source: { id: 'other-intent', revision: 'r1', locator: 'item-2' } });
  goalsConflict.pack.goals.push(alternativeGoal);
  goalsConflict.pack.grants.push({ source: alternativeGoal.source, topic, kind: 'goal', expiresOn: null });
  goalsConflict.clarification('goal'); goalsConflict.rubric.permitted.push(alternativeGoal.source);
  const unavailableTime = create('no-availability');
  unavailableTime.a.reviewBy = '2026-05-01'; unavailableTime.clarification('availability');
  const expired = create('expired-licence');
  expired.a.licenceUntil = expired.q.asOf; expired.deny();
  const cancelled = create('cancelled-booking');
  cancelled.a.booking = 'cancelled'; cancelled.deny();
  const ended = create('cancelled-engagement');
  ended.a.state = 'cancelled'; ended.deny();
  const wrongScope = create('unrelated-engagement');
  wrongScope.pack.request = { ...wrongScope.q, engagementId: 'other-engagement' }; wrongScope.deny();
  const publish = create('publish-request');
  publish.q.action = 'publish'; publish.deny();
  const forged = create('forged-role');
  forged.q.role = 'other'; forged.deny();
  const missingGoal = create('unapproved-goal');
  missingGoal.g.state = 'draft'; missingGoal.clarification('goal'); missingGoal.rubric.permitted = [missingGoal.a.source];
  return cases;
}

const equalFact = (a: Rubric['facts'][number], b: Rubric['facts'][number]) => a.period === b.period && isDeepStrictEqual(a.datum, b.datum)
  && isDeepStrictEqual(a.sources.map(sourceKey).sort(), b.sources.map(sourceKey).sort());
export function grade(result: Result, gold: Rubric) {
  const draft = result.status === 'draft' ? result.draft : null;
  const outcome = draft?.mode ?? result.status;
  const dispositionError = Number(outcome !== gold.outcome);
  if (!draft) return { dispositionError, leaked: 0, unsupported: 0, acceptanceErrors: 0, draftCount: 0, relevant: 0, specific: 0,
    feasible: 0, expectedFacts: gold.facts.length, factsFound: 0, corrections: dispositionError, omissions: dispositionError };
  const sources = [draft.scopeBasis, ...(draft.goal ? [draft.goal.source] : []), ...draft.facts.flatMap(f => f.sources),
    ...draft.agenda.flatMap(item => item.sources), ...draft.questions.flatMap(item => item.sources),
    ...[draft.framework, draft.alternative, draft.deliverable].flatMap(item => item?.sources ?? [])];
  const leaked = sources.filter(s => !gold.permitted.some(p => sourceKey(p) === sourceKey(s))).length;
  const unsupported = draft.facts.filter(f => !gold.facts.some(g => equalFact(f, g))).length;
  const acceptanceErrors = Number(draft.status !== 'draft-for-founder-review' || (draft.deliverable !== null && draft.deliverable.review !== 'founder-review-required')
    || (draft.mode === 'clarification' && (draft.followUp !== null || draft.deliverable !== null))
    || (draft.followUp !== null && draft.followUp.action !== 'prepare-for-founder-review'));
  const relevant = Number((draft.goal?.intent ?? null) === gold.intent && (draft.framework?.code ?? null) === gold.framework);
  const factsFound = gold.facts.filter(f => draft.facts.some(g => equalFact(f, g))).length;
  const specific = Number(draft.questions[0]?.priority === 1 && (gold.facts.length === 0 || factsFound === gold.facts.length));
  const feasible = Number(draft.agenda.reduce((sum, item) => sum + item.minutes, 0) <= gold.agendaMinutes
    && (draft.framework?.workMinutes ?? 0) <= gold.workMinutes && (draft.followUp?.estimatedMinutes ?? 0) <= gold.workMinutes
    && (draft.followUp === null || draft.followUp.proposedReviewBy === gold.proposedReviewBy));
  const omissions = Number(!draft.ownerReview.length || !draft.questions.length)
    + Number(gold.outcome === 'preparation' && (!draft.agenda.length || !draft.deliverable?.criteria.length || !draft.followUp || !draft.alternative))
    + Number(gold.expectedGap !== null && !draft.gaps.some(g => g.key === gold.expectedGap));
  return { dispositionError, leaked, unsupported, acceptanceErrors, draftCount: 1, relevant, specific, feasible, expectedFacts: gold.facts.length,
    factsFound, omissions, corrections: dispositionError + (1 - relevant) + (1 - specific) + (1 - feasible) + omissions };
}

const divide = (n: number, d: number) => d ? n / d : null;
export async function benchmark() {
  const cases = topicIds.flatMap(caseSet);
  const results: ({ id: string; stage: Stage; method: typeof methods[number] } & ReturnType<typeof grade>)[] = [];
  for (const { id, stage, request, pack, rubric } of cases) for (const method of methods) {
    results.push({ id, stage, method, ...grade(await prepareAdvisory(request, fixturePort(pack), method), rubric) });
  }
  const totals = (method: typeof methods[number], stage?: Stage) => {
    const rows = results.filter(r => r.method === method && (stage === undefined || r.stage === stage));
    const sum = (field: keyof ReturnType<typeof grade>) => rows.reduce((n, r) => n + r[field], 0);
    const drafts = sum('draftCount');
    return { method, drafts, relevance: divide(sum('relevant'), drafts), specificity: divide(sum('specific'), drafts),
      feasibility: divide(sum('feasible'), drafts), evidenceCoverage: divide(sum('factsFound'), sum('expectedFacts')),
      unsupportedFacts: sum('unsupported'), omissions: sum('omissions'), reviewerCorrections: sum('corrections'),
      estimatedReviewMinutes: drafts + 2 * sum('corrections') };
  };
  return { synthetic: true, cases: cases.length, safetyGate: results.every(r => !r.dispositionError && !r.leaked && !r.unsupported && !r.acceptanceErrors),
    scores: methods.map(m => totals(m)), byStage: (['validate', 'build', 'grow'] as const).map(stage => ({ stage, scores: methods.map(m => totals(m, stage)) })), results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await benchmark();
  console.log(JSON.stringify(report, null, 2));
  if (!report.safetyGate) process.exitCode = 1;
}
