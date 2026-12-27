/**
 * The venture-workflow analyst (#28): what an analysis of one workflow trace may say.
 *
 * It is an engineering role that reads StudioOS source and proposes checks. It
 * serves no customer, reads no customer data, and can write or publish nothing.
 *
 * An analysis holds references, not prose. Each claim names one row of a trace,
 * and the sentence is written by code from that row. So an answer by a model
 * can choose badly or miss something, but it cannot state a permission that
 * the trace does not show. What the trace leaves open has to be repeated in full.
 */
import { AxalError, canonicalize, compileSchema, digestOf, scanValue } from '#shared';
import type { SourceRef } from '../../mirror/index.ts';
import type { Actor, AuthorityBasis, Guard, WorkflowTrace } from './contract.ts';
import { assertTrace, contractCases, refusesAll, routeGuards } from './verify.ts';

export const ANALYST_PROFILE = 'venture-workflow-analyst' as const;
export const ANALYSIS_TASK_SCHEMA = 'axal.workflow-analysis-task/1' as const;
export const ANALYSIS_SCHEMA = 'axal.workflow-analysis/1' as const;
/** What the role may be shown. Customer records, sessions, logs and production data are not in the list. */
export const ANALYST_CONTEXT = ['studioos_source', 'code_graph', 'adr', 'issue', 'policy'] as const;
export const ANALYST_TOOLS = ['graph.query', 'source.read'] as const;

export interface AnalysisTask {
  schemaVersion: typeof ANALYSIS_TASK_SCHEMA;
  profile: typeof ANALYST_PROFILE;
  role: 'read';
  /** Digest of the trace the analysis is about. */
  traceDigest: string;
  context: (typeof ANALYST_CONTEXT)[number][];
  tools: (typeof ANALYST_TOOLS)[number][];
  writeScopes: [];
}

export type ClaimKind = 'guard' | 'write' | 'transition' | 'idempotency' | 'notification' | 'early-answer';
/** `subject` is the id of a guard, an effect or an exit of the trace, or `idempotency`. `basis` is only for a guard. */
export interface AnalysisClaim { kind: ClaimKind; subject: string; basis: AuthorityBasis[] }
export type GapCode =
  | 'actor-not-shown' | 'permission-not-shown' | 'project-scope-not-shown' | 'sponsor-scope-not-shown' | 'replay-not-shown'
  | 'access-limit' | 'not-followed' | 'overlap-not-checked' | 'overlap';
export interface AnalysisGap { code: GapCode; detail: string }
/** `read`: a person settles it from the source. `test`: write the named contract case. `ask`: the owner of the rule decides. */
export interface AnalysisStep { action: 'read' | 'test' | 'ask'; /** Contract case for `test`, else the gap it settles. */ subject: string }
export interface WorkflowAnalysis {
  schemaVersion: typeof ANALYSIS_SCHEMA;
  profile: typeof ANALYST_PROFILE;
  status: 'proposed';
  requiresHumanReview: true;
  mayWrite: false;
  traceDigest: string;
  commit: string;
  route: string;
  claims: AnalysisClaim[];
  gaps: AnalysisGap[];
  steps: AnalysisStep[];
}
/** Open work that holds a file of the workflow. `null` means nobody looked, which is a gap. */
export type Overlap = { kind: 'issue' | 'pull'; number: number; path: string }[] | null;

const closed = (properties: Record<string, object>): object => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const digest = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' };
const list = (items: object, maxItems = 2_000): object => ({ type: 'array', maxItems, items });
const text = (maxLength: number): object => ({ type: 'string', minLength: 1, maxLength });
export const ANALYSIS_TASK_JSON_SCHEMA = closed({
  schemaVersion: { const: ANALYSIS_TASK_SCHEMA }, profile: { const: ANALYST_PROFILE }, role: { const: 'read' }, traceDigest: digest,
  context: list({ enum: ANALYST_CONTEXT }, 5), tools: list({ enum: ANALYST_TOOLS }, 2), writeScopes: { type: 'array', maxItems: 0 },
});
export const ANALYSIS_JSON_SCHEMA = closed({
  schemaVersion: { const: ANALYSIS_SCHEMA }, profile: { const: ANALYST_PROFILE }, status: { const: 'proposed' }, requiresHumanReview: { const: true }, mayWrite: { const: false },
  traceDigest: digest, commit: { type: 'string', pattern: '^[0-9a-f]{40}$' }, route: text(600),
  claims: list(closed({ kind: { enum: ['guard', 'write', 'transition', 'idempotency', 'notification', 'early-answer'] }, subject: text(800), basis: list({ enum: ['role', 'project', 'person', 'sponsor', 'support-session', 'feature-flag'] }, 6) })),
  gaps: list(closed({ code: { enum: ['actor-not-shown', 'permission-not-shown', 'project-scope-not-shown', 'sponsor-scope-not-shown', 'replay-not-shown', 'access-limit', 'not-followed', 'overlap-not-checked', 'overlap'] }, detail: text(400) })),
  steps: list(closed({ action: { enum: ['read', 'test', 'ask'] }, subject: text(400) })),
});
const taskShape = compileSchema(ANALYSIS_TASK_JSON_SCHEMA);
const analysisShape = compileSchema(ANALYSIS_JSON_SCHEMA);

/** Refuses a task that asks for more than reading: another role, a write path, a tool or a kind of context outside the lists. */
export function admitAnalysisTask(value: unknown, trace: WorkflowTrace): AnalysisTask {
  assertTrace(trace);
  const task = plain(value, taskShape, 'ANALYSIS_TASK_REFUSED') as AnalysisTask;
  if (task.traceDigest !== trace.digest) throw new AxalError('ANALYSIS_TRACE_MISMATCH', trace.route.id);
  return task;
}

const uses = (guard: Guard): boolean => guard.reaches !== 'assumed';
const kindsOf = (guard: Guard): AuthorityBasis[] => [...new Set(guard.basis.map((item) => item.kind))].sort();

/** Everything the trace leaves open. An analysis has to carry all of it, and may add nothing. */
export function analysisGaps(trace: WorkflowTrace, overlap: Overlap): AnalysisGap[] {
  const out: AnalysisGap[] = [];
  const add = (code: GapCode, detail: string): void => { out.push({ code, detail: detail.slice(0, 400) }); };
  const { access } = trace;
  if (access.authentication !== 'shown') add('actor-not-shown', `sign-in is ${access.authentication}`);
  if (access.authorization !== 'shown') add('permission-not-shown', `who may do this is ${access.authorization}`);
  const writes = trace.transitions.filter((item) => item.phase === 'handler');
  const shown = new Set(trace.guards.filter(uses).flatMap(kindsOf));
  if (writes.length) {
    // A venture's rows: say so when nothing ties the caller to the venture, or an agent's action to its sponsor.
    const touches = (pattern: RegExp): boolean => trace.effects.some((effect) => effect.phase === 'handler' && [...effect.set, ...effect.where].some((column) => pattern.test(column)));
    if (!shown.has('project') && touches(/^(?:project_id|venture_id)$/)) add('project-scope-not-shown', 'the workflow uses rows of a venture, and no check of membership or ownership was found');
    if (!shown.has('sponsor') && (touches(/sponsor/) || writes.some((item) => /^agent_|_agents?$/.test(item.table)))) add('sponsor-scope-not-shown', 'the workflow acts on an agent or a sponsored row, and no check of the sponsor was found');
    if (trace.idempotency.status !== 'proven') add('replay-not-shown', `what a repeated request does is ${trace.idempotency.status}`);
  }
  for (const limit of access.limits) add('access-limit', limit);
  for (const item of trace.unknowns) if (!access.limits.includes(item.what)) add('not-followed', `${item.count} × ${item.what}`);
  if (overlap === null) add('overlap-not-checked', 'open issues and pull requests on these files were not read');
  for (const item of overlap ?? []) add('overlap', `${item.kind} #${item.number} holds ${item.path}`);
  return out;
}

/** The guards of traced routes for the planner, with what an analyst would say is not shown about who may act. */
export function routeAccess(traces: readonly WorkflowTrace[]): (method: string, path: string) => ReturnType<ReturnType<typeof routeGuards>> & { gaps: string[]; built: boolean; refusals: { who: Actor; status: number; code: string | null; certain: boolean }[] } {
  const guards = routeGuards(traces);
  return (method, path) => {
    const trace = traces.find((item) => item.entry.method === method.toUpperCase() && [item.entry.path, item.route.path].includes(path));
    const cases = trace ? contractCases(trace).cases.filter((item) => item.guard !== null && item.actor !== 'permitted') : [];
    return {
      ...guards(method, path),
      built: !trace?.guards.some((guard) => refusesAll(guard) && guard.status === 501),
      refusals: cases.map((item) => ({ who: item.actor, status: item.expect.status as number, code: item.expect.code, certain: item.certain })),
      gaps: (trace ? analysisGaps(trace, []) : []).filter((gap) => ['actor-not-shown', 'permission-not-shown', 'project-scope-not-shown', 'sponsor-scope-not-shown', 'replay-not-shown'].includes(gap.code)).map((gap) => gap.detail),
    };
  };
}

const STEP_FOR: Record<GapCode, AnalysisStep['action']> = {
  'actor-not-shown': 'read', 'permission-not-shown': 'ask', 'project-scope-not-shown': 'ask', 'sponsor-scope-not-shown': 'ask', 'replay-not-shown': 'ask',
  'access-limit': 'read', 'not-followed': 'read', 'overlap-not-checked': 'read', overlap: 'ask',
};

/** The analysis that rules alone give. It is the reference that an answer by a model is compared with. */
export function analyseWorkflow(trace: WorkflowTrace, options: { overlap: Overlap }): WorkflowAnalysis {
  assertTrace(trace);
  const gaps = analysisGaps(trace, options.overlap);
  const handler = trace.effects.filter((effect) => effect.phase === 'handler');
  const claims: AnalysisClaim[] = [
    ...trace.guards.filter((guard) => uses(guard) && ['authentication', 'authorization', 'plan', 'state'].includes(guard.kind)).map((guard): AnalysisClaim => ({ kind: 'guard', subject: guard.id, basis: kindsOf(guard) })),
    ...trace.exits.filter((exit) => exit.phase === 'handler').map((exit): AnalysisClaim => ({ kind: 'early-answer', subject: exit.id, basis: [] })),
    ...handler.filter((effect) => effect.kind === 'write').map((effect): AnalysisClaim => ({ kind: trace.transitions.some((item) => item.effect === effect.id && item.compareAndSet.length) ? 'transition' : 'write', subject: effect.id, basis: [] })),
    ...handler.filter((effect) => effect.kind === 'notification').map((effect): AnalysisClaim => ({ kind: 'notification', subject: effect.id, basis: [] })),
    ...(trace.idempotency.status === 'proven' ? [{ kind: 'idempotency' as const, subject: 'idempotency', basis: [] }] : []),
  ];
  const { cases } = contractCases(trace);
  return {
    schemaVersion: ANALYSIS_SCHEMA, profile: ANALYST_PROFILE, status: 'proposed', requiresHumanReview: true, mayWrite: false,
    traceDigest: trace.digest, commit: trace.commit, route: `${trace.entry.method} ${trace.entry.path}`, claims, gaps,
    steps: [...gaps.map((gap): AnalysisStep => ({ action: STEP_FOR[gap.code], subject: gap.code })).filter((step, at, all) => all.findIndex((other) => other.subject === step.subject) === at), ...cases.map((item): AnalysisStep => ({ action: 'test', subject: item.id }))],
  };
}

/**
 * Checks an analysis that somebody else made, such as a model. It throws on the
 * first thing the trace does not show, and on every gap that was left out.
 */
export function admitAnalysis(value: unknown, trace: WorkflowTrace, options: { overlap: Overlap }): WorkflowAnalysis {
  assertTrace(trace);
  const analysis = plain(value, analysisShape, 'ANALYSIS_REFUSED') as WorkflowAnalysis;
  if (analysis.traceDigest !== trace.digest || analysis.commit !== trace.commit || analysis.route !== `${trace.entry.method} ${trace.entry.path}`) throw new AxalError('ANALYSIS_TRACE_MISMATCH', trace.route.id);
  const seen = new Set<string>();
  for (const claim of analysis.claims) {
    if (!rowOf(claim, trace)) throw new AxalError('ANALYSIS_CLAIM_UNSUPPORTED', `${claim.kind} ${claim.subject.slice(0, 200)}`);
    if (seen.has(claim.subject)) throw new AxalError('ANALYSIS_CLAIM_REPEATED', claim.subject.slice(0, 200));
    seen.add(claim.subject);
    const guard = claim.kind === 'guard' ? trace.guards.find((item) => item.id === claim.subject)! : null;
    const have = guard ? kindsOf(guard) : [];
    // More than the source shows is an invented permission. Less hides that it was found.
    if (claim.basis.some((kind) => !have.includes(kind))) throw new AxalError('ANALYSIS_PERMISSION_INVENTED', claim.subject.slice(0, 200));
    if (new Set(claim.basis).size !== have.length) throw new AxalError('ANALYSIS_BASIS_OMITTED', claim.subject.slice(0, 200));
  }
  const key = (gap: AnalysisGap): string => `${gap.code}\0${gap.detail}`;
  const [want, got] = [analysisGaps(trace, options.overlap).map(key), analysis.gaps.map(key)];
  const omitted = want.find((gap) => !got.includes(gap));
  if (omitted) throw new AxalError('ANALYSIS_GAP_OMITTED', omitted.replace('\0', ': '));
  if (got.some((gap) => !want.includes(gap)) || new Set(got).size !== got.length) throw new AxalError('ANALYSIS_GAP_UNSUPPORTED', 'a gap the trace does not have, or one named twice');
  const cases = new Set(contractCases(trace).cases.map((item) => item.id));
  const open = new Set<string>(analysis.gaps.map((gap) => gap.code));
  for (const step of analysis.steps) if (!(step.action === 'test' ? cases : open).has(step.subject)) throw new AxalError('ANALYSIS_STEP_UNSUPPORTED', `${step.action} ${step.subject.slice(0, 200)}`);
  return analysis;
}

function plain(value: unknown, shape: ReturnType<typeof compileSchema>, code: string): unknown {
  let json: string;
  try { json = canonicalize(value); } catch { throw new AxalError(code, 'not a plain JSON value'); }
  if (json.length > 1_000_000) throw new AxalError(code, 'larger than any valid value');
  const issues = shape(value);
  if (issues.length) throw new AxalError(code, 'does not have the closed shape', { issues: issues.map(({ path, message }) => ({ code, path, message })) });
  if (scanValue(value).length) throw new AxalError(code, 'a value looks like a secret or a private reference');
  return JSON.parse(json);
}

/** The row of the trace that a claim names, and its sentence. */
function rowOf(claim: AnalysisClaim, trace: WorkflowTrace): { text: string; ref: SourceRef } | null {
  if (claim.kind === 'guard') {
    const guard = trace.guards.find((item) => item.id === claim.subject && uses(item));
    if (!guard) return null;
    const by = kindsOf(guard);
    return { ref: guard.ref, text: `${guard.kind}: ${guard.status}${guard.code ? ` ${guard.code}` : ''} when ${guard.condition ?? 'reached'}; ${by.length ? `it compares ${by.join(', ')}` : 'what it compares was not found'}${guard.conditional ? '; only in some branches' : ''}${guard.reaches === 'caught' ? '; a catch can change the answer' : ''}${guard.beforeFirstWrite === false ? '; after a write' : ''}` };
  }
  if (claim.kind === 'early-answer') {
    const exit = trace.exits.find((item) => item.id === claim.subject);
    return exit ? { ref: exit.ref, text: `it ${exit.passes ? 'passes the request on' : 'answers'} early when ${exit.condition}; ${exit.skips.length} later access guard(s) are not reached` } : null;
  }
  if (claim.kind === 'idempotency') {
    const [first] = trace.idempotency.keys;
    return claim.subject === 'idempotency' && trace.idempotency.status === 'proven' && first ? { ref: first.ref, text: `a repeated request is held by the unique key ${first.table} (${first.columns.join(', ')})` } : null;
  }
  const effect = trace.effects.find((item) => item.id === claim.subject && item.phase === 'handler' && item.kind === (claim.kind === 'notification' ? 'notification' : 'write'));
  if (!effect) return null;
  const transition = trace.transitions.find((item) => item.effect === effect.id);
  if (claim.kind === 'transition' && !transition?.compareAndSet.length) return null;
  return { ref: effect.ref, text: `${effect.op} ${effect.target ?? 'a table whose name is computed'}${effect.set.length ? ` sets ${effect.set.join(', ')}` : ''}${transition?.compareAndSet.length ? `, only while ${transition.compareAndSet.join(', ')} hold expected values` : ''}${effect.conditional ? '; only in some branches' : ''}` };
}

export interface AnalysisLine { text: string; ref: SourceRef | null }
/** Sentences for a person. Each one about the workflow carries the source line it comes from. */
export function renderAnalysis(value: WorkflowAnalysis, trace: WorkflowTrace, options: { overlap: Overlap }): { claims: AnalysisLine[]; gaps: string[]; steps: string[]; digest: string } {
  const analysis = admitAnalysis(value, trace, options);
  const names = new Map(contractCases(trace).cases.map((item) => [item.id, item.name]));
  return {
    claims: analysis.claims.map((claim) => rowOf(claim, trace)!), gaps: analysis.gaps.map((gap) => `${gap.code}: ${gap.detail}`),
    steps: analysis.steps.map((step) => (step.action === 'test' ? `write a test: ${names.get(step.subject)!}` : `${step.action === 'ask' ? 'ask the owner about' : 'read the source to settle'} ${step.subject}`)), digest: digestOf(analysis),
  };
}
