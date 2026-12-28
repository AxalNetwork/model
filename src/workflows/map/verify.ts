/** What a trace is used for: is it still true, what changed, and which cases should a test hold. */
import { AxalError, digestOf } from '#shared';
import type { GraphQueries, RouteChecks } from '../../graph/index.ts';
import { WORKFLOW_SCHEMA, type Actor, type AuthorityBasis, type Change, type ContractCase, type ContractCases, type Guard, type StaleInput, type TraceCheck, type TraceDiff, type WorkflowTrace } from './contract.ts';
import { loaderFor, routeDigest, schemaDigest, traceWorkflow, type BlobReader, type ThrownErrors } from './trace.ts';

/** Refuses a trace whose content does not match its own digest. */
export function assertTrace(trace: WorkflowTrace): void {
  if (trace.schemaVersion !== WORKFLOW_SCHEMA) throw new AxalError('WORKFLOW_SCHEMA_UNSUPPORTED', String(trace.schemaVersion));
  const { digest, ...rest } = trace;
  if (digestOf(rest) !== digest) throw new AxalError('WORKFLOW_DIGEST_MISMATCH', trace.route.id);
}

/** Every request that comes to the handler meets this refusal: the route is declared, and serves nobody. */
export const refusesAll = (guard: Guard): boolean => guard.phase === 'handler' && !guard.conditional && guard.reaches === 'answered' && guard.condition === null && guard.chain.length === 0;

/** Compares everything a trace was read from with a graph, usually of a later commit. */
export async function validateTrace(trace: WorkflowTrace, graph: GraphQueries, source: BlobReader, errors?: ThrownErrors): Promise<TraceCheck> {
  assertTrace(trace);
  const info = graph.info();
  if (info.repository !== trace.repository) throw new AxalError('WORKFLOW_REPOSITORY_MISMATCH', `${trace.repository} and ${info.repository}`);
  const loader = loaderFor(graph, source, errors);
  const changes: StaleInput[] = [];
  const seen = (kind: StaleInput['kind'], id: string, was: string, now: string | null): void => { if (now !== was) changes.push({ kind, id, change: now === null ? 'removed' : 'changed' }); };
  const tests = new Map(graph.applicableTests([trace.route.ref.path], 1).results.map((test) => [test.path, digestOf(test.ref.blob)]));
  for (const input of trace.inputs) {
    if (input.kind === 'route') seen('route', input.id, input.digest, graph.route(trace.entry.method, trace.entry.path).results.length ? routeDigest(graph, trace.entry) : null);
    else if (input.kind === 'function') { const body = await loader.load(input.id); seen('function', input.id, input.digest, body ? digestOf(body.facts?.text ?? body.node.ref.blob) : null); }
    else if (input.kind === 'constant') { const text = await loader.constant(input.id); seen('constant', input.id, input.digest, text === null ? null : digestOf(text)); }
    else if (input.kind === 'schema') seen('schema', input.id, input.digest, schemaDigest(graph, input.id));
    else { seen('test', input.id, input.digest, tests.get(input.id) ?? null); tests.delete(input.id); }
  }
  for (const path of tests.keys()) changes.push({ kind: 'test', id: path, change: 'added' });
  return { status: changes.length ? 'stale' : info.commit === trace.commit ? 'current' : 'unchanged', commit: info.commit, changes };
}

const kinds = (guard: Guard): string => [...new Set(guard.basis.map((item) => item.kind))].sort().join('+');
const refusal = (guard: Guard): string => `${guard.kind} ${guard.status} ${guard.code ?? '-'}`;

/** Two lists as counted keys: a key in both with other details is a change, not a loss and a gain. */
function compare(from: [string, string][], to: [string, string][]): Change[] {
  const group = (list: [string, string][]): Map<string, string[]> => { const out = new Map<string, string[]>(); for (const [key, detail] of list) out.set(key, [...(out.get(key) ?? []), detail].sort()); return out; };
  const [a, b] = [group(from), group(to)];
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((key): Change[] => {
    const [was, now] = [a.get(key), b.get(key)];
    if (!was) return [{ change: 'added', what: `${key} ${now!.join(' | ')}`.trim() }];
    if (!now) return [{ change: 'removed', what: `${key} ${was.join(' | ')}`.trim() }];
    return was.join('\n') === now.join('\n') ? [] : [{ change: 'changed', what: `${key}: ${was.join(' | ')} -> ${now.join(' | ')}` }];
  });
}

export function diffTraces(from: WorkflowTrace, to: WorkflowTrace): TraceDiff {
  assertTrace(from); assertTrace(to);
  const detail = (guard: Guard): string => `when ${guard.condition ?? 'always'}; checks ${kinds(guard) || 'nothing known'}; ${guard.beforeFirstWrite === false ? 'after a write' : 'before any write'}${guard.conditional ? '; in some branches' : ''}${guard.reaches === 'answered' ? '' : `; ${guard.reaches}`}`;
  const guards = compare(from.guards.map((guard) => [`${refusal(guard)} in ${guard.in}`, detail(guard)]), to.guards.map((guard) => [`${refusal(guard)} in ${guard.in}`, detail(guard)]));
  const effects = compare(from.effects.map((item) => [`${item.kind} ${item.op} ${item.target ?? '?'} in ${item.in}`, `set ${item.set.join(',')} where ${item.where.join(',')}${item.conflict ? ` on conflict ${item.conflict}` : ''}`]), to.effects.map((item) => [`${item.kind} ${item.op} ${item.target ?? '?'} in ${item.in}`, `set ${item.set.join(',')} where ${item.where.join(',')}${item.conflict ? ` on conflict ${item.conflict}` : ''}`]));
  const layer = (trace: WorkflowTrace): [string, string][] => trace.middleware.map((use) => [use.target ?? use.text, `${use.pattern ?? '?'} ${use.applies}`]);
  const middleware = compare(layer(from), layer(to));

  // Moving a guard to another function is not a loss. Losing its refusal, its evidence or its place is.
  const weakened: string[] = [];
  const strong = (guard: Guard): boolean => ['authentication', 'authorization', 'plan'].includes(guard.kind);
  const left = to.guards.filter(strong);
  const review: string[] = [];
  const digests = (trace: WorkflowTrace): Map<string, string> => new Map(trace.inputs.filter((item) => item.kind === 'function' || item.kind === 'constant').map((item) => [item.id, item.digest]));
  const [was, now] = [digests(from), digests(to)];
  const facts = (guard: Guard): string => [...new Set(guard.basis.map((item) => `${item.kind} ${item.detail}`))].sort().join('; ');
  const moved = new Map<string, string[]>();
  for (const guard of from.guards.filter(strong)) {
    const same = left.filter((other) => refusal(other) === refusal(guard));
    const best = same.find((other) => other.in === guard.in && other.condition === guard.condition) ?? same.find((other) => other.in === guard.in) ?? same.find((other) => other.condition === guard.condition) ?? same[0];
    if (!best) { weakened.push(`${refusal(guard)} is gone from ${guard.in}`); continue; }
    left.splice(left.indexOf(best), 1);
    if (guard.condition !== best.condition) review.push(`${refusal(guard)} in ${best.in} now refuses when ${best.condition ?? 'always'}, before when ${guard.condition ?? 'always'}`);
    if (facts(guard) !== facts(best)) review.push(`${refusal(guard)} in ${best.in} now compares ${facts(best) || 'nothing known'}, before ${facts(guard) || 'nothing known'}`);
    if ((guard.allows ?? []).join() !== (best.allows ?? []).join()) {
      const added = (best.allows ?? []).filter((role) => !guard.allows?.includes(role));
      // A role more may pass. A list that is no longer named, or that is shorter, needs a reader.
      if (guard.allows && best.allows && added.length) weakened.push(`${refusal(guard)} in ${best.in} now also lets ${added.join(', ')} pass`);
      else review.push(`${refusal(guard)} in ${best.in} now names ${best.allows?.join(', ') ?? 'no roles'}, before ${guard.allows?.join(', ') ?? 'no roles'}`);
    }
    for (const id of new Set([...guard.restsOn, ...best.restsOn])) if (was.get(id) !== now.get(id)) moved.set(id, [...(moved.get(id) ?? []), refusal(guard)]);
    const lost = [...new Set(guard.basis.map((item) => item.kind))].filter((kind) => !best.basis.some((item) => item.kind === kind));
    if (lost.length) weakened.push(`${refusal(guard)} no longer reads ${lost.join(', ')}`);
    if (guard.beforeFirstWrite === true && best.beforeFirstWrite === false) weakened.push(`${refusal(guard)} now comes after a write`);
    if (!guard.conditional && best.conditional) weakened.push(`${refusal(guard)} now runs in some branches only`);
    if (!guard.avoidable && best.avoidable) weakened.push(`${refusal(guard)} now runs only for what the caller chooses to send`);
    if (guard.stops && !best.stops && best.reaches !== 'answered') weakened.push(`${refusal(guard)} may no longer end the request`);
    if (guard.reaches === 'answered' && best.reaches !== 'answered') weakened.push(`${refusal(guard)} may no longer reach the caller`);
  }
  // A new way out before a guard lets a caller answer the guard by not meeting it.
  const skipped = (trace: WorkflowTrace, ids: string[]): string => [...new Set(ids.map((id) => refusal(trace.guards.find((guard) => guard.id === id)!)))].join(', ');
  for (const exit of to.exits) {
    if (!exit.skips.length) continue;
    const known = from.exits.find((other) => other.in === exit.in && other.condition === exit.condition);
    if (!known) review.push(`${exit.in} can now leave when ${exit.condition}, before ${skipped(to, exit.skips)}`);
    else { const [was, now] = [skipped(from, known.skips), skipped(to, exit.skips)]; if (was !== now) review.push(`${exit.in} leaves when ${exit.condition}, now before ${now}, earlier before ${was || 'no access guard'}`); }
  }
  for (const [id, by] of [...moved].sort(([a], [b]) => (a < b ? -1 : 1))) review.push(`${id} changed, and it decides ${[...new Set(by)].join(', ')}`);
  for (const use of from.middleware) {
    const now = to.middleware.find((other) => (other.target ?? other.text) === (use.target ?? use.text));
    if (!now) weakened.push(`middleware ${use.target ?? use.text} is gone`);
    else if (use.applies === 'always' && now.applies === 'maybe') weakened.push(`middleware ${use.target ?? use.text} may no longer run`);
  }
  return {
    from: from.digest, to: to.digest, equal: from.digest === to.digest, guards, effects, middleware,
    frontend: compare(from.frontend.map((item) => [item.symbol, '']), to.frontend.map((item) => [item.symbol, ''])),
    tests: compare(from.tests.map((item) => [item.path, '']), to.tests.map((item) => [item.path, ''])), exits: compare(from.exits.map((item) => [`leaves ${item.in} when ${item.condition}`, `status ${item.status ?? '?'}`]), to.exits.map((item) => [`leaves ${item.in} when ${item.condition}`, `status ${item.status ?? '?'}`])), weakened, review,
  };
}

const ACTOR: Record<AuthorityBasis, Actor | null> = { role: 'wrong-role', project: 'other-project', person: 'other-person', sponsor: 'no-sponsor', 'support-session': 'support-session', 'feature-flag': null };

/** Cases for the refusals the source shows, and one for a permitted request. */
export function contractCases(trace: WorkflowTrace): ContractCases {
  assertTrace(trace);
  const cases: ContractCase[] = [];
  const without: ContractCases['without'] = [];
  const tables = [...new Set(trace.transitions.filter((item) => item.phase === 'handler').map((item) => item.table))].sort();
  for (const guard of trace.guards) {
    if (guard.reaches === 'assumed') { without.push({ guard: guard.id, reason: 'how its callers use the refusal is not known' }); continue; }
    if (guard.kind === 'availability') { without.push({ guard: guard.id, reason: 'needs a fault in a dependency, not a request' }); continue; }
    let actors: Actor[] = ['permitted'];
    if (guard.kind === 'authentication') actors = ['anonymous'];
    if (guard.kind === 'authorization') {
      actors = [...new Set(guard.basis.map((item) => ACTOR[item.kind]))].filter((actor) => actor !== null);
      // Without evidence of what it checks, no actor can be named and none is guessed.
      if (!actors.length) { without.push({ guard: guard.id, reason: guard.basis.length ? 'depends on a setting, not on who asks' : 'nothing shows what authority it checks' }); continue; }
    }
    for (const actor of actors) cases.push({
      id: digestOf([trace.route.id, guard.id, actor]).slice(7, 19), name: `${actor} gets ${guard.status}${guard.code ? ` ${guard.code}` : ''}${guard.condition ? ` when ${guard.condition}` : ''}`, actor, request: trace.entry,
      expect: { status: guard.status, code: guard.code, noWriteTo: guard.beforeFirstWrite ? tables : [] }, guard: guard.id, certain: guard.reaches === 'answered', ref: guard.ref,
    });
  }
  cases.push({ id: digestOf([trace.route.id, 'permitted']).slice(7, 19), name: 'a permitted request succeeds', actor: 'permitted', request: trace.entry, expect: { status: 'success', code: null, noWriteTo: [] }, guard: null, certain: true, ref: trace.route.ref });
  return { cases, without };
}

/** Connects traces to the question interface of the graph. */
export function routeChecks(graph: GraphQueries, source: BlobReader): RouteChecks {
  return async (method, path) => {
    const trace = await traceWorkflow({ method, path }, { graph, source });
    return {
      statements: trace.guards.filter((guard) => guard.reaches !== 'assumed').map((guard) => ({ text: `${guard.kind}: ${guard.status}${guard.code ? ` ${guard.code}` : ''} when ${guard.condition ?? 'reached'}${guard.basis.length ? `, from ${[...new Set(guard.basis.map((item) => item.kind))].join(', ')}` : ''}${guard.conditional ? ' (in some branches)' : ''}${guard.reaches === 'caught' ? ' (an outer catch can change this answer)' : ''}`, symbol: guard.in, evidence: guard.ref })),
      missing: trace.unknowns.map((item) => ({ reason: item.what, count: item.count, examples: item.examples })),
    };
  };
}

/** Guards of known routes, in the form the request planner takes. A route without a trace, or with a guard that is not followed, is not established. */
export function routeGuards(traces: readonly WorkflowTrace[]): (method: string, path: string) => { established: boolean; guards: { name: string; ref: Guard['ref'] }[] } {
  for (const trace of traces) assertTrace(trace);
  return (method, path) => {
    const trace = traces.find((item) => item.entry.method === method.toUpperCase() && (item.entry.path === path || item.route.path === path));
    const guards = (trace?.guards ?? []).filter((guard) => ['authentication', 'authorization', 'plan'].includes(guard.kind) && guard.reaches !== 'assumed');
    // Both must be shown. A refusal that some requests can miss, or whose basis was not found, is not proof of who may call.
    return { established: trace?.access.authentication === 'shown' && trace.access.authorization === 'shown', guards: guards.map((guard) => ({ name: `${guard.status}${guard.code ? ` ${guard.code}` : ''}${guard.basis.length ? ` (${[...new Set(guard.basis.map((item) => item.kind))].join(', ')})` : ''}`, ref: guard.ref })) };
  };
}
