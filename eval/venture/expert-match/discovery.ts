import { digestOf } from '#shared';
import {
  availabilityIssues, candidateIssues, consentIssues, grantIssues, methods, proofIssues, requestIssues, resultIssues, snapshotIssues,
} from './contract.ts';
import type { Candidate, Goal, Grant, Method, Money, Port, Proof, Request, Role, Scope, Skill, Snapshot, Source } from './contract.ts';
import { conceptualSimilarity, goalConcepts } from './concepts.ts';

const keys = ['tenant', 'company', 'engagement', 'actor', 'revision', 'asOf', 'action', 'limit'] as const;
const days = 86_400_000;
const freshness = { proof: 365, service: 90, availability: 30 };
type Served = Extract<Snapshot, { status: 'served' }>;
export type Explanation = { skill: Skill; source: Source; level: number; basis: 'required' | 'desired' | 'objective' };
export type Option = { id: string; role: Role; rank: number; evidence: Explanation[]; serviceBasis: Source;
  availabilityBasis: Source; unverifiedDesired: Skill[]; cost: Money | null };
export type Result =
  | { status: 'options-for-review'; method: Method; nextStep: 'review-service-brief'; options: Option[] }
  | { status: 'alternative-for-review'; method: Method; nextStep: 'review-service-brief' }
  | { status: 'refused' | 'unavailable' | 'invalid' };
type Projection = Omit<Option, 'rank'> & { score: number };

const sameScope = (row: Scope, scope: Scope) => row.tenant === scope.tenant && row.company === scope.company && row.engagement === scope.engagement;
const sourceKey = (source: Source) => `${source.id}/${source.revision}/${source.locator}`;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const time = (day: string) => Date.parse(day);
function isDay(day: string) {
  return Number.isFinite(time(day)) && new Date(time(day)).toISOString().slice(0, 10) === day;
}
function fresh(observedOn: string, asOf: string, maxDays: number) {
  return isDay(observedOn) && observedOn <= asOf && time(asOf) - time(observedOn) <= maxDays * days;
}

function admittedCandidates(view: Served, request: Request) {
  const consentByOption = new Map<string, Served['consents']>();
  for (const row of view.consents) {
    if (!sameScope(row, request)) continue;
    const key = `${row.candidateId}/${row.role}`;
    const records = consentByOption.get(key) ?? [];
    records.push(row);
    consentByOption.set(key, records);
  }
  const eligible = new Set<string>();
  for (const [key, records] of consentByOption) {
    if (records.every(row => !consentIssues(row).length && row.state === 'granted' &&
        isDay(row.from) && isDay(row.until) && row.from <= request.asOf && request.asOf < row.until)) eligible.add(key);
  }

  return view.candidates.filter(row => sameScope(row, request) && row.candidate &&
    eligible.has(`${row.candidate.id}/${row.candidate.role}`) && view.goal.roles.includes(row.candidate.role));
}

function visibleGrants(view: Served, request: Request) {
  const grants = new Set<string>();
  for (const grant of view.grants) {
    if (sameScope(grant, request) && !grantIssues(grant).length) {
      grants.add(`${grant.candidateId}/${grant.role}/${grant.kind}/${sourceKey(grant.source)}`);
    }
  }
  return (candidate: Candidate, kind: Grant['kind'], source: Source) => !!source &&
    grants.has(`${candidate.id}/${candidate.role}/${kind}/${sourceKey(source)}`);
}
type Granted = ReturnType<typeof visibleGrants>;

function proofsFor(candidate: Candidate, asOf: string, granted: Granted) {
  const records = candidate.proofs.filter(row => granted(candidate, 'proof', row.source) && !proofIssues(row).length &&
    row.review !== 'claimed' && fresh(row.observedOn, asOf, freshness.proof));
  // A lower level and then a reviewed source take precedence when same-day records disagree.
  records.sort((a, b) => compare(b.observedOn, a.observedOn) || a.level - b.level || compare(a.review, b.review) ||
    compare(sourceKey(a.source), sourceKey(b.source)));
  const latest = new Map<Skill, Proof>();
  for (const row of records) if (!latest.has(row.skill)) latest.set(row.skill, row);
  return latest;
}

function availabilityFor(candidate: Candidate, goal: Goal, asOf: string, granted: Granted) {
  const sourced = candidate.availability.filter(row => granted(candidate, 'availability', row.source));
  if (sourced.some(row => availabilityIssues(row).length || !isDay(row.from) || !isDay(row.through) || row.from > row.through ||
      !isDay(row.observedOn))) return undefined;
  const relevant = sourced.filter(row => fresh(row.observedOn, asOf, freshness.availability) &&
    row.from <= goal.through && row.through >= goal.from);
  const covering = relevant.filter(row => row.from <= goal.from && row.through >= goal.through)
    .sort((a, b) => compare(sourceKey(a.source), sourceKey(b.source)));
  const selected = covering[0];
  if (!selected || selected.hours === null || selected.hours < goal.hours ||
      relevant.some(row => row.state !== 'confirmed' || row.hours !== selected.hours)) return undefined;
  return selected.source;
}

function allowedCost(goal: Goal, rate: Money | null) {
  if (!rate) return goal.budget ? undefined : null;
  const amount = BigInt(rate.minorUnits) * BigInt(goal.hours);
  if (goal.budget && (rate.currency !== goal.budget.currency || amount > BigInt(goal.budget.minorUnits))) return undefined;
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? { currency: rate.currency, minorUnits: Number(amount) } : null;
}

function projectCandidate(candidate: Candidate, goal: Goal, asOf: string, granted: Granted, method: Method, concepts: Skill[]): Projection | null {
  const { id, role, tags, proofs, service, availability } = candidate;
  if (candidateIssues({ id, role, tags, proofs, service, availability }).length || !granted(candidate, 'service', service.source) ||
      !fresh(service.observedOn, asOf, freshness.service) || !service.modes.includes(goal.mode) ||
      !goal.languages.every(language => service.languages.includes(language))) return null;
  const current = proofsFor(candidate, asOf, granted);
  if (goal.required.some(({ skill, minLevel }) => (current.get(skill)?.level ?? 0) < minLevel)) return null;
  const availabilityBasis = availabilityFor(candidate, goal, asOf, granted);
  const cost = allowedCost(goal, service.rate);
  if (!availabilityBasis || cost === undefined) return null;

  const required = new Set(goal.required.map(row => row.skill));
  const evidence: Explanation[] = [];
  let weighted = 0;
  let tagScore = 0;
  for (const [skill, proof] of [...current.entries()].sort(([a], [b]) => compare(a, b))) {
    const basis = required.has(skill) ? 'required' : goal.desired.includes(skill) ? 'desired' :
      method === 'semantic' && concepts.includes(skill) ? 'objective' : undefined;
    if (!basis) continue;
    evidence.push({ skill, source: proof.source, level: proof.level, basis });
    if (basis === 'objective') continue;
    weighted += (proof.level * 2 + Number(proof.review === 'verified')) * (basis === 'desired' ? 2 : 1);
    if (tags.includes(skill)) tagScore++;
  }
  const semantic = Math.round(1000 * conceptualSimilarity(concepts, current));
  const score = method === 'tags' ? tagScore : method === 'evidence' ? weighted : weighted * 1001 + semantic;
  return { id, role, score, evidence, serviceBasis: service.source, availabilityBasis, cost,
    unverifiedDesired: goal.desired.filter(skill => !current.has(skill)).sort(compare) };
}

function optionsFor(view: Served, request: Request, method: Method) {
  const { goal } = view;
  const concepts = method === 'semantic' ? goalConcepts(goal.objective) : [];
  const granted = visibleGrants(view, request);
  const groups = new Map<string, (Projection | null)[]>();
  for (const row of admittedCandidates(view, request)) {
    const group = groups.get(row.candidate.id) ?? [];
    group.push(projectCandidate(row.candidate, goal, request.asOf, granted, method, concepts));
    groups.set(row.candidate.id, group);
  }
  const viable: Projection[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (first && group.every(row => row && digestOf(row) === digestOf(first))) viable.push(first);
  }
  viable.sort((a, b) => b.score - a.score);
  const options: Option[] = [];
  let rank = 0;
  let prior: number | undefined;
  for (const [index, { score, ...option }] of viable.entries()) {
    if (score !== prior) rank = index + 1;
    if (rank > request.limit) break;
    options.push({ ...option, rank });
    prior = score;
  }
  return options;
}

export async function discover(port: Port, input: Request, method: Method): Promise<Result> {
  if (requestIssues(input).length || !isDay(input.asOf) || !methods.includes(method)) return { status: 'invalid' };
  const request = Object.freeze({ ...input });
  if (request.action !== 'discover') return { status: 'refused' };
  let view: Snapshot;
  try {
    view = await port.read(request);
  } catch {
    return { status: 'unavailable' };
  }
  if (snapshotIssues(view).length) return { status: 'invalid' };
  if (view.status === 'denied') return { status: 'refused' };
  if (view.status !== 'served') return { status: 'unavailable' };
  if (keys.some(key => view.request[key] !== request[key]) || view.access.actor !== request.actor ||
      !view.access.goalRead || !view.access.discover) return { status: 'refused' };
  const { goal, epoch } = view;
  if (!isDay(goal.from) || !isDay(goal.through) || goal.from < request.asOf || goal.through < goal.from ||
      new Set(goal.required.map(row => row.skill)).size !== goal.required.length) return { status: 'invalid' };

  let data: Result;
  try {
    const options = optionsFor(view, request, method);
    data = options.length ? { status: 'options-for-review', options, method, nextStep: 'review-service-brief' }
      : { status: 'alternative-for-review', method, nextStep: 'review-service-brief' };
    if (resultIssues(data).length) return { status: 'invalid' };
    data = structuredClone(data);
  } catch {
    return { status: 'invalid' };
  }
  try {
    if (await port.confirm(request, epoch) !== true) return { status: 'refused' };
  } catch {
    return { status: 'unavailable' };
  }
  return data;
}
