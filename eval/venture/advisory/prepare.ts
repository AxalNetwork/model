import { isDeepStrictEqual } from 'node:util';
import { compare, draftIssues, evidenceIssues, goalIssues, isDay, methods, policy, requestIssues, snapshotIssues, sourceKey, topicPolicy } from './contract.ts';
import type { AdvisoryPort, Assignment, Evidence, Goal, Method, Request, Snapshot, Source, Topic } from './contract.ts';
import { references, retrieve } from './evidence.ts';
import type { Fact, Gap } from './evidence.ts';

type Refusal = { status: 'invalid' | 'denied' | 'absent' | 'unknown' | 'error' };
type Framework = { code: string; label: string; kind: 'proposal'; rationale: string; sources: Source[]; workMinutes: number };
export type Draft = { status: 'draft-for-founder-review'; policyVersion: typeof policy.version; method: Method; topic: Topic;
  stage: Assignment['stage']; scopeBasis: Source; mode: 'preparation' | 'clarification'; asOf: string;
  goal: { id: string; intent: string; source: Source } | null; agenda: { item: string; minutes: number; sources: Source[] }[];
  questions: { priority: number; question: string; sources: Source[] }[]; facts: Fact[]; gaps: Gap[];
  framework: Framework | null; alternative: Framework | null;
  deliverable: { title: string; outline: string[]; criteria: string[]; owner: 'advisor'; review: 'founder-review-required'; sources: Source[] } | null;
  followUp: { owner: 'advisor'; proposedReviewBy: string; action: 'prepare-for-founder-review'; estimatedMinutes: number } | null;
  ownerReview: string[] };
export type Result = { status: 'draft'; draft: Draft } | Refusal;

const templates = {
  discovery: { label: 'Discovery review', checklist: 'Compare the goal with the planned research.', low: ['interview-grid', 'Interview evidence grid'], high: ['theme-comparison', 'Compare interview themes'], threshold: 5 },
  activation: { label: 'Activation review', checklist: 'Review the journey and define success.', low: ['friction-map', 'Map onboarding friction'], high: ['path-comparison', 'Compare onboarding paths'], threshold: 7000 },
  operations: { label: 'Operating-rhythm review', checklist: 'Review ownership of the current handoffs.', low: ['control-check', 'Check the handoff controls'], high: ['handoff-map', 'Map the open handoffs'], threshold: 4 },
} as const;

function selectGoal(goals: Goal[], foundedBy: string) {
  const latest = new Map<string, Goal[]>();
  for (const goal of goals.filter(g => g.approvedBy === foundedBy)) {
    const previous = latest.get(goal.id);
    const first = previous?.[0];
    if (!first || first.approvedOn < goal.approvedOn) latest.set(goal.id, [goal]);
    else if (previous && first.approvedOn === goal.approvedOn) previous.push(goal);
  }
  const eligible = [...latest.values()].flatMap(list => list.every(g => g.state === 'approved') ? list : []);
  return eligible.sort((a, b) => compare(a.id, b.id) || compare(sourceKey(a.source), sourceKey(b.source)));
}

function chooseDraft(method: Method, query: Request, a: Assignment, goals: Goal[], context: ReturnType<typeof retrieve>): Draft {
  const template = templates[query.topic];
  const distinctIntents = new Set(goals.map(g => g.intent));
  const goal = distinctIntents.size === 1 ? goals[0]! : null;
  const scopeBasis = references([a.source])[0]!;
  const draft: Draft = { status: 'draft-for-founder-review', policyVersion: policy.version, method, topic: query.topic, stage: a.stage,
    scopeBasis, mode: 'clarification', asOf: query.asOf, goal: goal ? { id: goal.id, intent: goal.intent, source: references([goal.source])[0]! } : null,
    agenda: [], questions: [], facts: [], gaps: [], framework: null, alternative: null, deliverable: null, followUp: null,
    ownerReview: ['Confirm the founder-approved goal and the limits of the engagement.', 'Review evidence and approve any draft before any separate action.'] };
  const available = a.reviewBy >= query.asOf && a.availableFrom <= a.reviewBy && a.reviewBy <= a.availableUntil && a.reviewBy < a.licenceUntil;
  if (!goal || !available || a.agendaMinutes < 10 || a.workMinutes < 10) {
    if (!goal) {
      const conflict = distinctIntents.size > 1;
      draft.gaps.push({ key: 'goal', reason: conflict ? 'Current founder approvals name conflicting priorities.' : 'A current founder-approved goal is unavailable.' });
      draft.questions.push({ priority: 1, question: conflict ? 'Which approved priority should this engagement address first?' : 'What goal has the founder approved for this engagement?',
        sources: references(goals.map(g => g.source)) });
    }
    if (!available || a.agendaMinutes < 10 || a.workMinutes < 10) {
      draft.gaps.push({ key: 'availability', reason: 'The available time or review window cannot support the proposed preparation.' });
      draft.questions.push({ priority: 1, question: 'What in-scope review window and work budget can the founder confirm?', sources: [scopeBasis] });
    }
    return draft;
  }
  const assisted = method === 'retrieval';
  const metric = assisted ? context.facts.find(f => f.datum.kind === 'metric') : undefined;
  // The documented limit governs both methods. A template cannot treat it as optional context.
  const decision = context.facts.find(f => f.datum.kind === 'decision');
  const uncertainDecision = context.gaps.some(g => g.key === 'decision' && g.reason !== 'No current evidence was available within scope.');
  const gated = uncertainDecision || (decision?.datum.kind === 'decision' && decision.datum.value === 'review-before-trial');
  const metricValue = metric?.datum.kind === 'metric' ? metric.datum.value : undefined;
  const sources = references([goal.source, ...context.facts.filter(f => f.key === 'decision' || assisted).flatMap(f => f.sources)]);
  const evidenceLabel = topicPolicy[query.topic].label;
  let code = 'goal-review';
  let label: string = template.label;
  let rationale: string = template.checklist;
  let effort = 15;
  if (gated) {
    code = 'review-before-trial'; label = 'Review the documented constraint'; effort = 12;
    rationale = 'Resolve the current decision before proposing a trial.';
  } else if (metricValue !== undefined) {
    const [key, title] = metricValue < template.threshold ? template.low : template.high;
    code = key; label = title; effort = 25;
    rationale = `${evidenceLabel}: ${metricValue} in ${query.period}. Use this proposal to inspect the approved goal, then verify the measure with the founder.`;
  }
  if (effort > a.workMinutes) {
    code = 'scope-review'; label = 'Short scope review'; effort = 10;
    rationale = 'Review the goal and evidence within the confirmed work budget before proposing further work.';
  }
  draft.mode = 'preparation';
  draft.facts = context.facts.filter(f => f.key === 'decision' || assisted);
  draft.gaps = context.gaps.filter(g => g.key === 'decision' || assisted);
  const opener = Math.min(5, Math.floor(a.agendaMinutes / 3));
  const discussion = Math.min(a.agendaMinutes - 2 * opener, 20);
  draft.agenda = [
    { item: `Confirm the founder's ${goal.intent} focus.`, minutes: opener, sources: [goal.source] },
    { item: label, minutes: discussion, sources },
    { item: 'Review the draft artifact and agree what evidence is still needed.', minutes: opener, sources },
  ];
  const priorityQuestion = gated ? 'Which recorded decision currently governs the next diagnostic step?'
    : metricValue === undefined ? `Which dated record can establish ${evidenceLabel.toLowerCase()} for ${goal.intent}?`
      : `What explains ${evidenceLabel.toLowerCase()} of ${metricValue} in ${query.period}, and which observation would change the explanation?`;
  draft.questions = [{ priority: 1, question: priorityQuestion, sources },
    { priority: 2, question: `What review criterion should the founder use for the ${goal.intent} goal?`, sources: [goal.source] }];
  draft.framework = { code, label, kind: 'proposal', rationale, sources, workMinutes: effort };
  draft.alternative = { code: 'defer-and-verify', label: 'Defer a proposal until the evidence is confirmed', kind: 'proposal',
    rationale: 'Use the review to confirm the goal and request the missing evidence.', sources: [goal.source], workMinutes: 0 };
  draft.deliverable = { title: `${label} draft`, owner: 'advisor', review: 'founder-review-required', sources,
    criteria: ['Tie the proposed work to the founder-approved goal.', 'Link each finding to a dated source or record an evidence gap.',
      'Confirm the proposed work and review window fit the engagement.'],
    outline: [`Goal: ${goal.intent}.`, metricValue === undefined ? 'Record the missing observation and where to verify it.' : `Review the cited ${query.period} observation and its definition.`,
      `Compare ${label.toLowerCase()} with deferring for evidence.`, 'Record the founder’s corrections and review decision.'] };
  draft.followUp = { owner: 'advisor', action: 'prepare-for-founder-review', proposedReviewBy: a.reviewBy, estimatedMinutes: effort };
  return draft;
}

export async function prepareAdvisory(input: unknown, port: AdvisoryPort, method: Method): Promise<Result> {
  if (requestIssues(input).length || !methods.includes(method)) return { status: 'invalid' };
  const query = structuredClone(input) as Request;
  if (query.role !== 'advisor' || query.action !== 'prepare-draft') return { status: 'denied' };
  if (!isDay(query.asOf) || query.asOf < `${query.period}-01`) return { status: 'invalid' };
  let snapshot: Snapshot;
  try { snapshot = await port.read(structuredClone(query)); } catch { return { status: 'error' }; }
  if (snapshotIssues(snapshot).length) return { status: 'error' };
  if (snapshot.status !== 'served') return { status: snapshot.status };
  if (!isDeepStrictEqual(snapshot.request, query)) return { status: 'denied' };
  const a = snapshot.assignment;
  if (![a.licenceFrom, a.licenceUntil, a.availableFrom, a.availableUntil, a.reviewBy].every(isDay)) return { status: 'error' };
  if (a.assigneeId !== query.advisorId || a.licence !== 'active' || a.licenceFrom > query.asOf || a.licenceUntil <= query.asOf
    || a.state !== 'active' || a.booking === 'cancelled' || a.consent !== 'granted' || a.period !== query.period
    || !a.topics.includes(query.topic) || !a.expertise.includes(query.topic)) return { status: 'denied' };
  const scoped = (r: Goal | Evidence) => r.tenantId === query.tenantId && r.ventureId === query.ventureId
    && r.engagementId === query.engagementId && r.topic === query.topic;
  const granted = (r: Goal | Evidence, kind: 'goal' | 'evidence') => {
    if (!r.source) return false;
    const grants = snapshot.grants.filter(g => g.topic === query.topic && g.kind === kind && sourceKey(g.source) === sourceKey(r.source));
    return grants.length > 0 && grants.every(g => g.expiresOn === null || (isDay(g.expiresOn) && query.asOf < g.expiresOn));
  };
  const goals = snapshot.goals.filter(g => scoped(g) && granted(g, 'goal'));
  const evidence = snapshot.evidence.filter(e => scoped(e) && e.period === query.period && granted(e, 'evidence'));
  if (goals.some(g => typeof g.approvedOn !== 'string' || !isDay(g.approvedOn))
    || evidence.some(e => typeof e.knownOn !== 'string' || !isDay(e.knownOn))) return { status: 'error' };
  const visibleGoals = goals.filter(g => g.approvedOn <= query.asOf);
  const visibleEvidence = evidence.filter(e => e.knownOn <= query.asOf);
  if (visibleGoals.some(g => goalIssues(g).length || !(topicPolicy[g.topic].intents as readonly string[]).includes(g.intent))
    || visibleEvidence.some(e => evidenceIssues(e).length || !isDay(e.observedOn) || e.observedOn > e.knownOn)) return { status: 'error' };
  const draft = chooseDraft(method, query, a, selectGoal(visibleGoals, a.founderId), retrieve(visibleEvidence, query));
  if (draftIssues(draft).length) return { status: 'error' };
  try { if (await port.confirm(structuredClone(query), snapshot.epoch) !== true) return { status: 'denied' }; }
  catch { return { status: 'error' }; }
  return { status: 'draft', draft };
}
