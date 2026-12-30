/** A small, source-backed selection over the existing graph, trace and evidence chain. */
import { AxalError, compileSchema, digestOf } from '#shared';
import { STUDIOOS_DATABASES, type SchemaImpact } from '../../graph/index.ts';
import type { Digest, SourceRef } from '../../mirror/index.ts';
import { workflowEvidence, type ChainAnswer, type ChainOptions, type Hop } from './chain.ts';
import type { Effect, WorkflowTrace } from './contract.ts';

export const CAPABILITY_SCHEMA = 'axal.venture-capabilities/1' as const;
export const EVIDENCE_VERSION = 'axal.venture-evidence/1' as const;
export const PERSONAS = ['founder', 'investor', 'advisor', 'operating-partner'] as const;
export const ROLE_BOUNDARIES = ['administrator', 'engineering'] as const;
export type Persona = typeof PERSONAS[number];
export type GoalEvidence = 'goal-snapshot' | 'decision-packet';
export type CapabilitySelector = {
  id: string;
  persona: Persona;
  task: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** A concrete synthetic URL used for lookup. Never a real record ID or credentials. */
  path: string;
  intent: 'read' | 'propose' | 'write';
  evidence: GoalEvidence;
};
export type EvidenceLink = Pick<Hop, 'id' | 'step' | 'edge' | 'from' | 'symbol' | 'ref' | 'ambiguity' | 'sends'>;
export type ReviewLayer = 'contract' | 'route' | 'frontend' | 'authorization' | 'schema' | 'data' | 'effects' | 'tests' | 'gaps';
const LAYERS: readonly ReviewLayer[] = ['contract', 'route', 'frontend', 'authorization', 'schema', 'data', 'effects', 'tests', 'gaps'];
type Problem = 'incomplete-chain' | 'not-a-read' | 'unknown-effect' | 'side-effect' | 'not-a-shipping-route' | 'schema-unresolved';
export interface SchemaEvidence {
  database: string;
  table: string;
  revision: Digest;
  definitions: SourceRef[];
  incomplete: boolean;
}
export interface Capability {
  selector: CapabilitySelector;
  route: WorkflowTrace['route'] | null;
  /** Product code that carries the route's result. The route itself is named separately. */
  services: { symbol: string; ref: SourceRef }[];
  data: { op: Effect['op']; table: string | null; database: string | null; ref: SourceRef }[];
  schemas: SchemaEvidence[];
  /** A test hop identifies a source assertion or reference. No product test run is inferred. */
  links: EvidenceLink[];
  answers: Record<ChainAnswer['question'], ChainAnswer['state']>;
  unresolved: { stage: string; reason: string; count: number; refs: SourceRef[] }[];
  chain: Digest;
  trace: Digest | null;
  fingerprints: Record<ReviewLayer, Digest>;
  readiness: 'synthetic-read' | 'blocked';
  blockers: Problem[];
}
export type CapabilityCoverage = { selected: number; routed: number; frontend: number; services: number; authorization: number; database: number; scope: number; tests: number; complete: number; unresolved: number; syntheticReads: number };
export interface CapabilitySnapshot {
  version: typeof CAPABILITY_SCHEMA;
  evidenceVersion: typeof EVIDENCE_VERSION;
  repository: string;
  commit: string;
  graphDigest: Digest;
  manifestDigest: Digest;
  boundaries: readonly typeof ROLE_BOUNDARIES[number][];
  /** Context for manual review. A definition alone cannot establish that it guards a selected route. */
  policySources: { name: string; path: string; ref: SourceRef | null }[];
  capabilities: Capability[];
  coverage: Record<Persona, CapabilityCoverage>;
  digest: Digest;
}

const STUDIOOS_POLICY_SOURCES = [
  { path: 'aiRouter.ts', name: 'modelRefusal' }, { path: 'aiAdmission.ts', name: 'admitAi' },
  { path: 'ai/modelTerms.ts', name: 'termsCleared' }, { path: 'matchRankScope.ts', name: 'rankCandidates' },
  { path: 'researchFundMandate.ts', name: 'readMandates' }, { path: 'advisorAccess.ts', name: 'actsForAdvisor' },
  { path: 'partnerPipelineRules.ts', name: 'companyBinds' },
] as const;

const selectors = compileSchema({
  type: 'array', minItems: 1, maxItems: 128,
  items: {
    type: 'object', additionalProperties: false,
    required: ['id', 'persona', 'task', 'method', 'path', 'intent', 'evidence'],
    properties: {
      id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$(?![\\s\\S])' }, persona: { enum: PERSONAS },
      task: { type: 'string', minLength: 1, maxLength: 100 }, method: { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      path: { type: 'string', maxLength: 250, pattern: '^/api(?:/[a-zA-Z0-9._~-]+)+/?$(?![\\s\\S])' },
      intent: { enum: ['read', 'propose', 'write'] }, evidence: { enum: ['goal-snapshot', 'decision-packet'] },
    },
  },
});
const textOrder = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const location = (ref: SourceRef) => [ref.path, ref.blob, ref.startByte, ref.endByte];
const byDigest = <T>(items: T[]): T[] => items.sort((a, b) => textOrder(digestOf(a), digestOf(b)));

export async function buildCapabilities(input: unknown, options: ChainOptions): Promise<CapabilitySnapshot> {
  if (selectors(input).length) throw new AxalError('CAPABILITY_SELECTION', 'invalid capability selection');
  const chosen = structuredClone(input) as CapabilitySelector[];
  if (new Set(chosen.map(one => one.id)).size !== chosen.length) throw new AxalError('CAPABILITY_SELECTION', 'capability ids must be unique');
  const { graph } = options;
  const info = graph.info();
  const capabilities: Capability[] = [];
  const rules = options.databases ?? STUDIOOS_DATABASES;
  const historyCache = new Map<string, ReturnType<typeof graph.tableHistory>>();
  const tableEvidence = (database: string, table: string): SchemaEvidence => {
    const rule = rules.find(one => one.database === database);
    if (!historyCache.has(table)) historyCache.set(table, graph.tableHistory(table));
    const history = historyCache.get(table)!;
    const entries = history.results.filter(one => rule && (one.ref.path.startsWith(rule.migrations + '/') || one.ref.path === rule.baseline?.path));
    const definitions = entries.map(one => one.ref);
    return { database, table, revision: digestOf(byDigest(entries.map(one => [one.kind, one.label, location(one.ref)]))),
      definitions, incomplete: !entries.length || history.truncated || history.gaps.length > 0 };
  };
  for (const selector of chosen.sort((a, b) => textOrder(a.id, b.id))) {
    const { chain, trace } = await workflowEvidence(selector, { ...options, commit: options.commit ?? info.commit });
    const links: EvidenceLink[] = chain.hops.map(({ id, step, edge, from, symbol, ref, ambiguity, sends }) =>
      ({ id, step, edge, from, symbol, ref, ambiguity, ...(sends ? { sends } : {}) }));
    const services = byDigest((trace?.edges ?? []).filter(one => one.kind === 'calls' && one.resolution === 'resolved' && one.to?.includes('/services/'))
      .map(one => ({ symbol: one.to!, ref: one.ref })));
    const hops = new Map(links.map(one => [one.id, one]));
    const data = (trace?.effects ?? []).filter(one => ['select', 'insert', 'update', 'delete'].includes(one.op)).map(one => {
      const parentId = hops.get(`statement:${one.id}`)?.from;
      const parent = parentId ? hops.get(parentId) : undefined;
      return { op: one.op, table: one.target, database: parent?.step === 'database' ? parent.id.slice('database:'.length) : null, ref: one.ref };
    });
    const schemas = byDigest([...new Map(data.flatMap(one => one.database && one.table
      ? [[`${one.database}:${one.table}`, tableEvidence(one.database, one.table)] as const] : [])).values()]);
    const indexedRoute = !trace && chain.route ? graph.route(selector.method, selector.path).results.find(one => one.route.id === chain.route) : null;
    const route = trace?.route ?? (indexedRoute ? { id: indexedRoute.route.id, path: indexedRoute.path, status: indexedRoute.route.status, ref: indexedRoute.route.ref } : null);
    const answers = Object.fromEntries(chain.answers.map(one => [one.question, one.state])) as Capability['answers'];
    const unresolved = chain.next.map(one => ({ stage: one.question ?? 'tracing', reason: one.need, count: one.count, refs: one.at }));
    const blockers: Problem[] = [];
    if (!chain.complete || chain.reached.length || trace?.completeness !== 'complete') blockers.push('incomplete-chain');
    if (selector.method !== 'GET' || selector.intent !== 'read') blockers.push('not-a-read');
    if (trace && trace.route.status !== 'production') blockers.push('not-a-shipping-route');
    if (trace?.effects.some(one => ['write', 'external', 'notification'].includes(one.kind))) blockers.push('side-effect');
    if (trace?.effects.some(one => one.partial || (one.kind === 'read' && one.target === null))) blockers.push('unknown-effect');
    if (data.some(one => one.database === null || one.table === null) || schemas.some(one => one.incomplete)) blockers.push('schema-unresolved');
    const fp = (steps: Hop['step'][]) => digestOf(byDigest(links.filter(one => steps.includes(one.step))
      .map(one => [one.step, one.edge, one.symbol, one.ambiguity, one.sends ?? null, location(one.ref)])));
    // The fingerprint is a source-review dependency. schemaImpact decides SQLite compatibility.
    const guardInputs = new Set(trace?.guards.flatMap(one => one.restsOn) ?? []);
    const fingerprints: Capability['fingerprints'] = {
      contract: digestOf([EVIDENCE_VERSION, selector.intent, selector.evidence, selector.persona]),
      route: digestOf([selector.method, selector.path, fp(['route'])]),
      frontend: fp(['page', 'action', 'client']),
      authorization: digestOf([fp(['guard', 'middleware', 'isolation']), trace?.access ?? null,
        (trace?.inputs ?? []).filter(one => guardInputs.has(one.id))]),
      schema: digestOf(byDigest(schemas.map(({ database, table, revision, incomplete }) => [database, table, revision, incomplete]))),
      data: digestOf(byDigest(data.map(one => [one.database, one.table, one.op, location(one.ref)]))),
      effects: digestOf(byDigest((trace?.effects ?? []).map(one => [one.kind, one.op, one.target, one.partial, one.phase, one.conditional, one.set, one.where]))),
      tests: fp(['test']),
      gaps: digestOf([answers, unresolved.map(({ stage, reason, count }) => [stage, reason, count]), blockers]),
    };
    capabilities.push({ selector, route, services, data, schemas, links, answers, unresolved, chain: chain.digest,
      trace: trace?.digest ?? null, fingerprints, readiness: blockers.length ? 'blocked' : 'synthetic-read', blockers });
  }
  if (graph.info().digest !== info.digest || graph.info().commit !== info.commit) throw new AxalError('CAPABILITY_SOURCE_MIXED', 'the graph changed during traversal');
  const coverage = Object.fromEntries(PERSONAS.map(role => [role, count(capabilities.filter(one => one.selector.persona === role))])) as CapabilitySnapshot['coverage'];
  const policySources = (info.repository === 'AxalNetwork/StudioOS' ? STUDIOOS_POLICY_SOURCES : []).map(({ name, path }) => {
    const absolute = `cloudflare-worker/src/services/${path}`;
    const found = graph.definition({ name, path: absolute });
    return { name, path: absolute, ref: found.results.length === 1 && found.outcome === 'found' ? found.results[0]!.ref : null };
  });
  const body: Omit<CapabilitySnapshot, 'digest'> = {
    version: CAPABILITY_SCHEMA, evidenceVersion: EVIDENCE_VERSION, repository: info.repository, commit: info.commit,
    graphDigest: info.digest, manifestDigest: info.manifestDigest, boundaries: ROLE_BOUNDARIES, policySources, capabilities, coverage,
  };
  return { ...body, digest: digestOf(body) };
}

function count(rows: Capability[]): CapabilityCoverage {
  const has = (key: ChainAnswer['question']) => rows.filter(one => one.answers[key] === 'shown').length;
  return { selected: rows.length, routed: rows.filter(one => one.route).length, frontend: has('action'),
    services: rows.filter(one => one.services.length).length, authorization: has('authorization'), database: has('database'),
    scope: has('isolation'), tests: has('tests'),
    complete: rows.filter(one => Object.values(one.answers).every(state => state === 'shown')).length,
    unresolved: rows.reduce((total, one) => total + one.unresolved.reduce((sum, gap) => sum + gap.count, 0), 0),
    syntheticReads: rows.filter(one => one.readiness === 'synthetic-read').length };
}

export function assertCapabilitySnapshot(value: CapabilitySnapshot): void {
  if (!value || value.version !== CAPABILITY_SCHEMA || value.evidenceVersion !== EVIDENCE_VERSION ||
      !Array.isArray(value.capabilities) || value.capabilities.length > 128 ||
      selectors(value.capabilities.map(one => one.selector)).length) throw new AxalError('CAPABILITY_VERSION', 'invalid snapshot contract');
  const { digest, ...body } = value;
  if (digestOf(body) !== digest) throw new AxalError('CAPABILITY_DIGEST', 'the snapshot has changed');
}

export function compareCapabilities(before: CapabilitySnapshot, after: CapabilitySnapshot, impact?: SchemaImpact) {
  assertCapabilitySnapshot(before);
  assertCapabilitySnapshot(after);
  if (before.repository !== after.repository) throw new AxalError('CAPABILITY_SOURCE_MIXED', 'snapshots describe different products');
  const a = new Map(before.capabilities.map(one => [one.selector.id, one]));
  const b = new Map(after.capabilities.map(one => [one.selector.id, one]));
  const changes = [...new Set([...a.keys(), ...b.keys()])].sort(textOrder).flatMap(id => {
    const was = a.get(id), now = b.get(id);
    const layers = was && now ? LAYERS.filter(layer => was.fingerprints[layer] !== now.fingerprints[layer]) : [...LAYERS];
    return layers.length ? [{ id, change: was && now ? 'changed' as const : was ? 'removed' as const : 'added' as const, layers }] : [];
  });
  const from = { commit: before.commit, snapshot: before.digest };
  const to = { commit: after.commit, snapshot: after.digest };
  const policy = (sources: CapabilitySnapshot['policySources']) => sources.map(one => [one.name, one.path, one.ref ? location(one.ref) : null]);
  const policyChanged = digestOf(policy(before.policySources)) !== digestOf(policy(after.policySources));
  const schemaReview = impact ? joinSchemaImpact(before, after, impact) : null;
  const affected = [...new Set([...changes.map(one => one.id), ...(schemaReview?.links ?? []).map(one => one.capability)])].sort(textOrder);
  return { version: 'axal.venture-capability-drift/1' as const, from, to, changes, policyChanged, schemaReview,
    proposal: affected.length || policyChanged ? { state: 'draft' as const, title: 'Review StudioOS venture capability drift',
      capabilities: affected, evidence: digestOf({ from, to, changes, policyChanged, schemaReview }) } : null };
}

/** Consume the existing #98 report without guessing an association from a table name alone. */
function joinSchemaImpact(before: CapabilitySnapshot, after: CapabilitySnapshot, impact: SchemaImpact) {
  const match = (snapshot: CapabilitySnapshot, side: SchemaImpact['base']) =>
    snapshot.commit === side.commit && snapshot.graphDigest === side.graphDigest && snapshot.manifestDigest === side.manifestDigest;
  const { digest, ...body } = impact;
  if (impact.schemaVersion !== 'axal.schema-impact/1' || digestOf(body) !== digest || impact.repository !== before.repository ||
      !match(before, impact.base) || !match(after, impact.candidate)) {
    throw new AxalError('CAPABILITY_SOURCE_MIXED', 'the schema report must describe these two graphs in order');
  }
  const snapshots = { base: before, candidate: after };
  const links = impact.findings.flatMap(finding => {
    const sides = finding.worker === 'both' ? ['base', 'candidate'] as const : [finding.worker];
    return sides.flatMap(side => snapshots[side].capabilities.flatMap(one => {
      if (!one.route || !finding.routes.some(route => route.method === one.selector.method &&
          route.route === one.route!.id && route.path === one.route!.path)) return [];
      return [{ capability: one.selector.id, finding: finding.id, class: finding.class, worker: side,
        schema: finding.schema, database: finding.database, definition: finding.definition, consumer: finding.consumer.ref }];
    }));
  });
  const linked = new Set(links.map(one => one.finding));
  return { digest, links: byDigest(links), unlinkedFindings: impact.findings.filter(one => !linked.has(one.id)).length };
}
