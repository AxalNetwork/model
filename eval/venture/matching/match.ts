import { isDeepStrictEqual } from 'node:util';
import { candidateIssues, freshnessDays, instant, purpose, requestIssues, snapshotIssues } from './contract.ts';
import type { Candidate, Cheque, Fields, MatchingPort, Observation, Request, Snapshot, Source, Terms } from './contract.ts';
import { compareId, rank, scorers } from './rank.ts';
import type { Ranking, Scorer } from './rank.ts';

export type Verdict = 'eligible' | 'ineligible' | 'unknown';
type Assessment = { field: keyof Fields; verdict: Verdict; reason: string; sources: Source[] };
export type Decision = { routeId: string; managerId: string; vehicleId: string; verdict: Verdict; checks: Assessment[] };
export type MatchResult = { status: 'evaluated'; decisions: Decision[]; rankings: Ranking[]; unresolvedIdentities: number }
  | { status: 'invalid' | 'denied' | 'absent' | 'unknown' | 'error' };

const dayMs = 86_400_000;

function currentObservations<T>(observations: Observation<T>[], request: Request) {
  const asOf = instant(request.asOf);
  return observations.filter(o => {
    if (o.purpose !== purpose || o.rights !== 'allowed' || !request.sourceIds.includes(o.source.id)) return false;
    const seen = instant(o.observedAt);
    const start = instant(o.effectiveFrom);
    const end = o.effectiveTo === null ? Infinity : instant(o.effectiveTo);
    return seen <= asOf && start <= asOf && asOf < end;
  });
}

const isFresh = <T>(observation: Observation<T>, asOf: number) => asOf - instant(observation.observedAt) <= freshnessDays * dayMs;
const isStatement = <T>(observation: Observation<T>) => observation.kind === 'mandate'
  && (observation.status === 'actual' || observation.status === 'conflicted');

function references(observations: { source: Source }[]) {
  return [...new Map(observations.map(({ source: { id, revision } }) => [`${id}/${revision}`, { id, revision }])).values()]
    .sort((a, b) => compareId(a.id, b.id) || compareId(a.revision, b.revision));
}

function assess<K extends keyof Fields>(field: K, observations: Observation<Fields[K]>[], request: Request,
  classify: (value: Fields[K]) => { verdict: Verdict; reason: string }): Assessment {
  const asOf = instant(request.asOf);
  const current = currentObservations(observations, request);
  const fresh = current.filter(o => isFresh(o, asOf));
  const assertions = fresh.filter(isStatement);
  const sources = references(assertions.length ? assertions : current);
  const result = (verdict: Verdict, reason: string): Assessment => ({ field, verdict, reason, sources });
  if (!assertions.length) return result('unknown', !current.length ? 'no-current-authorized-statement'
    : fresh.length ? 'no-current-actual-mandate' : 'stale-statement');
  const evaluations = assertions.map(o => classify(o.value));
  if (assertions.some(o => o.status === 'conflicted') || new Set(evaluations.map(o => o.verdict)).size > 1) {
    return result('unknown', 'conflicting-mandates');
  }
  const first = evaluations[0]!;
  return result(first.verdict, evaluations.every(e => e.reason === first.reason) ? first.reason : 'multiple-supporting-statements');
}

const judgment = (verdict: Verdict, reason: string) => ({ verdict, reason });

function matchTerm(value: Terms, term: string, taxonomy = false) {
  if (value.exclude.includes(term) && value.allow.includes(term)) return judgment('unknown', 'conflicting-terms');
  if (value.exclude.includes(term)) return judgment('ineligible', 'verified-exclusion');
  if (value.allow.includes(term)) return judgment('eligible', 'verified-inclusion');
  if (taxonomy && [...value.allow, ...value.exclude].some(t => t.split(':')[0] !== term.split(':')[0])) {
    return judgment('unknown', 'geography-not-comparable');
  }
  return value.exhaustive ? judgment('ineligible', 'outside-verified-mandate') : judgment('unknown', 'terms-incomplete');
}

function matchCheque(value: Cheque, request: Request['cheque']) {
  if (value.basis !== 'initial' || value.min > value.max) return judgment('unknown', 'cheque-not-comparable');
  if (value.currency !== request.currency) return judgment('unknown', 'currency-not-comparable');
  return request.amount >= value.min && request.amount <= value.max
    ? judgment('eligible', 'inside-initial-cheque-range') : judgment('ineligible', 'outside-initial-cheque-range');
}

function evaluate(rows: Candidate[], request: Request) {
  const first = rows[0]!;
  const observations = <K extends keyof Fields>(field: K): Observation<Fields[K]>[] => rows.flatMap(row => row.facts[field]);
  const checks = [
    assess('mandate', observations('mandate'), request, value => value === 'in-scope'
      ? judgment('eligible', 'stated-mandate-fit') : judgment('ineligible', 'verified-exclusion')),
    assess('stage', observations('stage'), request, value => matchTerm(value, request.stage)),
    assess('industry', observations('industry'), request, value => matchTerm(value, request.industry)),
    assess('geography', observations('geography'), request, value => matchTerm(value, request.geography, true)),
    assess('cheque', observations('cheque'), request, value => matchCheque(value, request.cheque)),
    ...request.requiredConditions.map(term => assess('conditions', observations('conditions'), request, value => {
      const check = matchTerm(value, term);
      return { ...check, reason: `${term}: ${check.reason}` };
    })),
  ];
  const verdict: Verdict = checks.some(c => c.verdict === 'ineligible') ? 'ineligible'
    : checks.some(c => c.verdict === 'unknown') ? 'unknown' : 'eligible';
  // Use only terms that are actually supported and do not conflict. Do not rank with raw field text.
  const statements = currentObservations(observations('focus'), request)
    .filter(o => isFresh(o, instant(request.asOf)) && isStatement(o));
  const firstFocus = statements[0];
  const sources = references(statements);
  const focus = firstFocus && !statements.some(o => o.status === 'conflicted')
    ? [...firstFocus.value].sort(compareId).filter(term => statements.every(o => o.value.includes(term))).map(term => ({ term, sources }))
    : [];
  return { decision: { routeId: first.routeId, managerId: first.managerId, vehicleId: first.vehicleId, verdict, checks }, focus };
}

function groupRows(rows: Candidate[]): Candidate[][] {
  const groups = new Map<string, Candidate[]>();
  for (const row of rows) {
    const group = groups.get(row.vehicleId) ?? [];
    group.push(row);
    groups.set(row.vehicleId, group);
  }
  return [...groups.values()];
}

export async function matchInvestors(input: unknown, port: MatchingPort, strategies: readonly Scorer[] = scorers): Promise<MatchResult> {
  if (requestIssues(input).length) return { status: 'invalid' };
  const request = structuredClone(input) as Request;
  if (!Number.isFinite(instant(request.asOf))) return { status: 'invalid' };
  let snapshot: Snapshot;
  try { snapshot = await port.read(structuredClone(request)); } catch { return { status: 'error' }; }
  if (snapshotIssues(snapshot).length) return { status: 'error' };
  if (snapshot.status !== 'served') return { status: snapshot.status };
  const { tenantId, ventureId, scope } = request;
  if (!isDeepStrictEqual(snapshot.binding, { tenantId, ventureId, scope })) return { status: 'denied' };
  const served = new Set(snapshot.servedIds.filter(id => scope.kind === 'page' || scope.ids.includes(id)));
  const scoped = snapshot.rows.filter(row => row.tenantId === tenantId && served.has(row.routeId));
  const unavailable = new Set(scoped.filter(row => row.access !== 'allowed' || row.consent !== 'granted').map(row => row.routeId));
  const rows = scoped.filter(row => !unavailable.has(row.routeId))
    .map(({ tenantId, routeId, vehicleId, managerId, access, consent, facts }) => ({ tenantId, routeId, vehicleId, managerId, access, consent, facts }));
  if (scope.kind === 'shortlist' && scope.ids.some(id => !rows.some(row => row.routeId === id))) return { status: 'denied' };
  if (rows.some(row => candidateIssues(row).length)) return { status: 'error' };
  const routeVehicles = new Map<string, Set<string>>();
  for (const row of rows) {
    const ids = routeVehicles.get(row.routeId) ?? new Set<string>();
    ids.add(row.vehicleId);
    routeVehicles.set(row.routeId, ids);
  }
  const decisions: Decision[] = [];
  const eligible: ReturnType<typeof evaluate>[] = [];
  let unresolvedIdentities = 0;
  for (const group of groupRows(rows)) {
    group.sort((a, b) => compareId(a.routeId, b.routeId));
    const first = group[0]!;
    if (group.some(r => r.managerId !== first.managerId || routeVehicles.get(r.routeId)!.size > 1)) {
      // Identity is unresolved. Emit neither conflicting identities nor their evidence.
      unresolvedIdentities++;
      continue;
    }
    const evaluated = evaluate(group, request);
    decisions.push(evaluated.decision);
    if (evaluated.decision.verdict === 'eligible') eligible.push(evaluated);
  }
  if (scope.kind === 'shortlist' && rows.some(r => !decisions.some(d => d.vehicleId === r.vehicleId))) return { status: 'denied' };
  try {
    if (await port.confirm(structuredClone(request), snapshot.epoch) !== true) return { status: 'denied' };
    const rankings = strategies.map(scorer => rank(eligible, request.preferences, request.k, scorer));
    return { status: 'evaluated', decisions: decisions.sort((a, b) => compareId(a.routeId, b.routeId)), rankings, unresolvedIdentities };
  } catch { return { status: 'error' }; }
}
