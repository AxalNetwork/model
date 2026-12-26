import { AxalError, digestOf, linkTo, validateRecord, type Link, type SourceRef } from '#shared';
import type { Plan as WorkPlan } from '../planning/spec/index.ts';
import { assertTrace, contractCases, type AuthorityBasis, type Guard, type WorkflowTrace } from '../workflows/map/index.ts';

export const VENTURE_PROFILE = 'venture-workflow-analyst';
type Place = { path: string; line: number; commit: string; blob: string };
/** Who may do this, for which project, and under which sponsor. `session` asks whether anybody is signed in at all. */
export type PermissionQuestion = 'session' | 'role' | 'person' | 'project' | 'sponsor';
/**
 * `checked`: a refusal before the first write that every request passes, in a decision that the map calls shown. `unproven`: a refusal exists, and some requests
 * may miss it. `not_seen`: the source that was followed shows none. `compares` says what the refusals look at, and only a
 * person can say whether that is enough. None of the three states says that somebody has access.
 */
export type PermissionFinding = { question: PermissionQuestion; state: 'checked' | 'unproven' | 'not_seen'; why: string; compares: string[]; places: Place[] };
export type VentureBlocker = { code: 'PATH_MISSING' | 'TRACE_STALE' | 'PLAN_MISSING' | 'PLAN_OF_ANOTHER_COMMIT' | 'PLAN_BLOCKED'; detail: string };
export type VentureAnalysis = {
  schemaVersion: 'axal.venture-analysis/1'; profile: typeof VENTURE_PROFILE;
  /** Always a proposal. `deferred` names what stands in the way. */
  status: 'proposed' | 'deferred'; blockers: VentureBlocker[];
  request: { method: string; path: string }; repository: string; commit: string; traceDigest: string | null; planDigest: string | null;
  permissions: PermissionFinding[];
  /** Questions that the source leaves open while the request writes something. A person answers them, never the model. */
  gaps: PermissionQuestion[];
  /** Tests to write. They say what the source states, not that the service does it. */
  qa: { step: string; certain: boolean; place: Place }[];
  uncertain: string[]; knowledge: Link[];
  remoteMutation: 'disabled'; requiresHumanReview: true; digest: string;
};
export type VentureInput = {
  request: { method: string; path: string };
  /** The commit that is analysed now, as the graph reports it. */
  repository: string; commit: string;
  /** From #27, or null if the route does not exist at this commit. */
  trace: WorkflowTrace | null;
  /** From #28. It knows duplicates, claims and owned paths. */
  plan: WorkPlan | null;
  /** Research passages that the rights check already released. */
  knowledge: readonly SourceRef[]; project: string;
};

const BASIS: Record<Exclude<PermissionQuestion, 'session'>, AuthorityBasis> = { role: 'role', person: 'person', project: 'project', sponsor: 'sponsor' };
const placeOf = (r: Guard['ref']): Place => ({ path: r.path, line: r.startLine, commit: r.commit, blob: r.blob });
const firm = (g: Guard): boolean => g.reaches === 'answered' && !g.conditional && g.beforeFirstWrite !== false;

function finding(question: PermissionQuestion, trace: WorkflowTrace): PermissionFinding {
  const guards = trace.guards.filter((g) => (question === 'session' ? g.kind === 'authentication' : g.kind === 'authorization' && g.basis.some((b) => b.kind === BASIS[question])));
  const places = guards.map((g) => placeOf(g.ref));
  const compares = [...new Set(guards.flatMap((g) => g.basis.filter((b) => question === 'session' || b.kind === BASIS[question]).map((b) => b.detail)))].sort();
  if (!guards.length) return { question, state: 'not_seen', why: 'no refusal that reads this was found on the way that was followed', compares, places };
  const seen = question === 'session' ? trace.access.authentication : trace.access.authorization;
  if (guards.some(firm)) {
    if (seen === 'shown') return { question, state: 'checked', why: 'a refusal comes before the first write', compares, places };
    return { question, state: 'unproven', why: `a refusal comes before the first write, but the map calls this decision ${seen}`, compares, places };
  }
  return { question, state: 'unproven', why: 'the refusal can be skipped, comes after a write, or may not reach the caller', compares, places };
}

/**
 * What an engineer has to know before changing a venture workflow. Deterministic: it joins the workflow map and the
 * request planner and adds no opinion. It cannot publish, and it names no person, customer or grant.
 */
export function ventureAnalysis(input: VentureInput): VentureAnalysis {
  const { request, repository, commit, trace, plan } = input;
  for (const s of input.knowledge) {
    const valid = validateRecord(s, { project: input.project, kind: 'SourceRef' });
    if (!valid.ok || s.rights !== 'permitted' || s.sensitivity === 'restricted' || (s.evidenceState !== 'observed' && s.evidenceState !== 'verified')) throw new AxalError('SOURCE_INVALID', `${s.id} may not be used here`);
  }
  if (trace) {
    assertTrace(trace);
    if (trace.repository !== repository || trace.entry.method !== request.method || trace.entry.path !== request.path) throw new AxalError('TRACE_MISMATCH', 'the trace is about another request or repository');
  }
  const blockers: VentureBlocker[] = [];
  const usable = trace?.commit === commit ? trace : null;
  if (!trace) blockers.push({ code: 'PATH_MISSING', detail: `${request.method} ${request.path} does not exist at this commit` });
  else if (!usable) blockers.push({ code: 'TRACE_STALE', detail: 'the trace was read at another commit' });
  if (!plan) blockers.push({ code: 'PLAN_MISSING', detail: 'nobody looked for other work on this' });
  else if (plan.repository !== repository || plan.commit !== commit) blockers.push({ code: 'PLAN_OF_ANOTHER_COMMIT', detail: 'the request plan was made at another commit' });
  else for (const b of plan.proposal.blockers) blockers.push({ code: 'PLAN_BLOCKED', detail: `${b.code}: ${b.detail}` });

  const permissions = usable ? (['session', 'role', 'person', 'project', 'sponsor'] as const).map((q) => finding(q, usable)) : [];
  const writes = usable !== null && usable.effects.some((e) => e.kind === 'write');
  const { cases, without } = usable ? contractCases(usable) : { cases: [], without: [] };
  const uncertain = [
    ...(usable?.access.limits.map((l) => `access: ${l}`) ?? []),
    ...(usable?.unknowns.map((u) => `${u.what} (${u.count})`) ?? []), ...without.map((w) => `no test for ${w.guard}: ${w.reason}`),
    ...(usable && usable.idempotency.status !== 'proven' ? [`a repeated request may act twice: replay protection is ${usable.idempotency.status}`] : []), ...(plan?.specification.unknowns ?? []),
  ];
  const body: Omit<VentureAnalysis, 'digest'> = {
    schemaVersion: 'axal.venture-analysis/1', profile: VENTURE_PROFILE, status: blockers.length ? 'deferred' : 'proposed', blockers, request, repository, commit, traceDigest: trace?.digest ?? null, planDigest: plan?.digest ?? null, permissions,
    gaps: writes ? permissions.filter((p) => p.state !== 'checked').map((p) => p.question) : [],
    qa: cases.map((c) => ({ step: `As ${c.actor}, send ${c.request.method} ${c.request.path}. Expect ${c.name}${c.expect.noWriteTo.length ? `, and no new or changed row in ${c.expect.noWriteTo.join(', ')}` : ''}.`, certain: c.certain, place: placeOf(c.ref) })),
    uncertain, knowledge: input.knowledge.map((s) => linkTo('input', s)), remoteMutation: 'disabled', requiresHumanReview: true,
  };
  return { ...body, digest: digestOf(body) };
}
