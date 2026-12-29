/**
 * From a schema change back to the page (#98, #135): the statement that meets it, the route that runs the statement, the
 * guards in force, the client method, the component, the page and the tests that name the request.
 *
 * `schemaImpact` finds the statements and their routes, and `evidenceChain` reads one request. This module joins the two for
 * every statement of a change. A stage that was not settled keeps its reason, and a walk that a limit left out is counted.
 * The schema report asks what the change takes away. What the new Worker already needs from it is read from the same
 * report made the other way round, `back`, where everything that is added is something that goes away.
 * A walk of the old Worker is read from the base commit, and one of the new Worker from the candidate. They are never mixed.
 */
import ts from 'typescript';
import { AxalError, digestOf, type Clock } from '#shared';
import { checkStatement, replaySchema, STUDIOOS_DATABASES, type DatabaseRule, type Graph, type SchemaFinding, type SchemaImpact, type SymbolUse } from '../../graph/index.ts';
import type { CommitSha, Digest, SourceRef } from '../../mirror/index.ts';
import { evidenceChain, type ChainLimits, type ChainQuestion, type ChainStep, type EvidenceChain, type TestSends } from './chain.ts';
import type { BlobReader } from './trace.ts';

export const CHANGE_CHAINS = 'axal.change-chains/1' as const;
export type ChangeStage = 'statement' | 'route' | 'guard' | 'client' | 'action' | 'page' | 'test';
export const CHANGE_STAGES: ChangeStage[] = ['statement', 'route', 'guard', 'client', 'action', 'page', 'test'];
export type ReasonCode =
  | 'no-caller' // nothing outside of tests uses the function
  | 'no-route' // something uses it, and no route was reached
  | 'by-reference' // a step names the function and does not call it, so it may not run
  | 'several-routes' // the address has more than one route, so another one can answer it
  | 'guard-open' | 'client-open' | 'test-open' // the request was read, and `detail` says what stands open
  | 'no-client' | 'no-action' | 'no-page'
  | 'earlier-stage' // a stage before it is open, so there was nothing to follow
  | 'limit'; // `detail` names it
export interface StageReason { code: ReasonCode; detail: string }
/** `shown`: nothing that was left unread could change it. `partial`: links were found, and something stands open. `open`: no link. */
export interface StageReading { stage: ChangeStage; state: 'shown' | 'partial' | 'open'; hops: string[]; because: StageReason[] }
export interface ChangeHop { /** Only on a test: what it does with the request. */ sends?: TestSends; id: string; stage: ChangeStage | 'change'; from: string | null; edge: string; symbol: string; text: string; /** Other targets this link could have. */ ambiguity: number; ref: SourceRef }
/** What was read of one request in one commit. Several walks can end in it. */
export interface RequestReading { id: string; worker: 'base' | 'candidate'; commit: CommitSha; method: string; path: string; route: string; hops: ChangeHop[]; stages: StageReading[]; /** Digest of the evidence chain it comes from. Null when it was not read. */ chain: Digest | null }
export interface ChangeWalk {
  id: string; changes: string[]; findings: string[];
  /** The class of the finding. `new-use`: the statement of the new Worker names a table that only the new schema has. */
  class: 'definite' | 'probable' | 'new-use';
  worker: 'base' | 'candidate'; commit: CommitSha;
  /** Id in `requests`. Null when no route was reached. */
  request: string | null;
  /** The change, the statement, and the uses up to the route. */
  hops: ChangeHop[];
  stages: StageReading[];
  /** A guard of the route rests on this statement. */
  decides: boolean;
  complete: boolean;
}
/** What one Worker lacks on one schema: a table, a view or a column. */
export interface ChangeNeed { worker: 'base' | 'candidate'; change: string; table: string; symbol: string; ref: SourceRef }
export interface ChangeLimits { /** Uses followed from a statement up to its route. */ depth: number; /** Routes of one statement. */ fanOut: number; /** Functions followed from one statement up to its routes. */ symbols: number; walks: number; /** Requests that are read. */ requests: number; hops: number; milliseconds: number }
export const CHANGE_LIMITS: ChangeLimits = { depth: 10, fanOut: 20, symbols: 3_000, walks: 2_000, requests: 250, hops: 20_000, milliseconds: 600_000 };
export interface ChangeChains {
  schemaVersion: typeof CHANGE_CHAINS; repository: string; base: CommitSha; candidate: CommitSha; impact: Digest; back: Digest;
  requests: RequestReading[]; walks: ChangeWalk[];
  /** Findings that could not be judged, so there is no statement to walk from. */
  unjudged: { finding: string; class: 'unknown' | 'unsupported'; worker: 'base' | 'candidate' | 'both'; schema: 'base' | 'candidate'; changes: string[]; what: string; ref: SourceRef; /** The text is one statement that makes what that schema lacks, so it stands in `makes` too. */ itself: boolean }[];
  /** Statements that name a table or view which only the new schema has. The old Worker can name it too. */
  needs: ChangeNeed[];
  /** Of `needs`: statements that were not shown to fit the new table or view. The schema report does not compare them. */
  unfit: ChangeNeed[];
  /** Reads of a row that has no such value on the old schema. */
  onOld: { finding: string; worker: 'base' | 'candidate' | 'both'; changes: string[]; what: string; ref: SourceRef }[];
  /** A statement in the source of a Worker makes what that schema lacks. Whether it runs first was not followed. */
  makes: (ChangeNeed & { schema: 'base' | 'candidate' })[];
  /** Columns whose name is too common to look up every read of it. `schema` is the one that lacks them. */
  readNear: { schema: 'base' | 'candidate'; detail: string }[];
  /** Findings in the schema itself: a view, a trigger or a migration. What fires or reads them is not followed. */
  inSchema: { finding: string; what: string; ref: SourceRef }[];
  /** Changes that no statement was found to meet. That is no proof that none does. */
  quiet: string[];
  counts: {
    statements: number; walks: number; complete: number; unresolved: number; requests: number; completeRequests: number;
    stages: Record<ChangeStage, Record<StageReading['state'], number>>;
    /** Walks that each reason stands in, without `earlier-stage`. */
    reasons: { stage: ChangeStage; code: ReasonCode; detail: string; walks: number }[];
  };
  limits: ChangeLimits; reached: (keyof ChangeLimits)[]; /** Walks that a limit left out. They count as unresolved. */ leftOut: number;
  /** Statements whose uses were not followed to the end. More routes can lead to them, so `leftOut` and `unresolved` are then the least there are. */ notFollowed: number;
 
  digest: Digest;
}
export interface ChangeSide { graph: Graph; source: BlobReader }
export interface ChangeOptions { /** `schemaImpact` of the same two commits, from the candidate to the base. */ back: SchemaImpact; base: ChangeSide; candidate: ChangeSide; clock: Clock; databases?: readonly DatabaseRule[]; limits?: Partial<ChangeLimits>; /** Limits of one request. */ chain?: Partial<ChainLimits> }

interface Seed { worker: 'base' | 'candidate'; class: ChangeWalk['class']; symbol: string; ref: SourceRef; text: string; changes: Set<string>; findings: Set<string>; decides: Set<string> }
type Route = Pick<SchemaFinding['routes'][number], 'method' | 'path' | 'route' | 'chain'>;
interface Climb { routes: Route[]; cut: 'depth' | 'symbols' | null }
const RANK: ChangeWalk['class'][] = ['definite', 'new-use', 'probable'];
const REST: ChangeStage[] = ['guard', 'client', 'action', 'page', 'test'];
/** A use that names a function without calling it. */
const WEAK = new Set(['references', 'imports', 'exports']);
const STAGE_OF: Partial<Record<ChainStep, ChangeStage>> = { middleware: 'guard', guard: 'guard', client: 'client', action: 'action', page: 'page', test: 'test' };
const earlier = (stage: ChangeStage): StageReading => ({ stage, state: 'open', hops: [], because: [{ code: 'earlier-stage', detail: 'a stage before it is open' }] });
const stateOf = (hops: string[], because: StageReason[]): StageReading['state'] => (!hops.length ? 'open' : because.length ? 'partial' : 'shown');

export async function changeChains(impact: SchemaImpact, options: ChangeOptions): Promise<ChangeChains> {
  const limits: ChangeLimits = { ...CHANGE_LIMITS, ...options.limits };
  for (const [name, value] of Object.entries(limits)) if (!Number.isSafeInteger(value) || value < 1 || value > (CHANGE_LIMITS[name as keyof ChangeLimits] ?? 0) * 4) throw new AxalError('CHANGE_LIMIT', `${name} must be a whole number from 1 to ${(CHANGE_LIMITS[name as keyof ChangeLimits] ?? 0) * 4}`);
  const { digest, ...rest } = impact;
  if (digestOf(rest) !== digest) throw new AxalError('CHANGE_IMPACT_INVALID', 'the schema report does not fit its digest');
  for (const side of ['base', 'candidate'] as const) { const info = options[side].graph.info(); if (info.commit !== impact[side].commit || info.digest !== impact[side].graphDigest || info.repository !== impact.repository) throw new AxalError('CHANGE_COMMIT_MIXED', `the ${side} graph is not the one that the schema report was made from`); }
  const { back } = options;
  const { digest: backDigest, ...backRest } = back;
  if (digestOf(backRest) !== backDigest) throw new AxalError('CHANGE_IMPACT_INVALID', 'the schema report from new to old does not fit its digest');
  for (const [one, other] of [['base', 'candidate'], ['candidate', 'base']] as const) if (back[one].commit !== impact[other].commit || back[one].graphDigest !== impact[other].graphDigest) throw new AxalError('CHANGE_COMMIT_MIXED', 'the schema report from new to old is about other graphs');
  const started = options.clock.nowMs();
  const late = (): boolean => options.clock.nowMs() - started > limits.milliseconds;
  const reached = new Set<keyof ChangeLimits>();
  let leftOut = 0;
  let room = limits.hops;

  // --- Statements that meet a change --------------------------------------
  const seeds = new Map<string, Seed>();
  const open: Omit<ChangeChains['unjudged'][number], 'itself'>[] = [];
  const inSchema: ChangeChains['inSchema'] = [];
  // The report puts what is definite first, so the first finding of a statement gives its class and its place.
  const plant = (seed: Omit<Seed, 'changes' | 'findings' | 'decides'>, changes: string[], finding: string | null, decides: string[]): void => {
    const key = JSON.stringify([seed.worker, seed.symbol, seed.text]);
    const known = seeds.get(key) ?? { ...seed, changes: new Set<string>(), findings: new Set<string>(), decides: new Set<string>() };
    for (const id of changes) known.changes.add(id);
    if (finding) known.findings.add(finding);
    for (const id of decides) known.decides.add(id);
    seeds.set(key, known);
  };
  for (const item of impact.findings) {
    if (item.class === 'unknown' || item.class === 'unsupported') { open.push({ finding: item.id, class: item.class, worker: item.worker, schema: item.schema, changes: item.changes, what: item.what, ref: item.consumer.ref }); continue; }
    if (item.consumer.kind !== 'statement' && item.consumer.kind !== 'field') { inSchema.push({ finding: item.id, what: item.what, ref: item.consumer.ref }); continue; }
    // Wrong by itself, so there is no change to walk from. The brief counts it.
    if (!item.changes.length) continue;
    const worker = item.worker === 'base' ? 'base' : 'candidate';
    plant({ worker, class: item.class, symbol: item.consumer.symbol, ref: item.consumer.ref, text: `${item.consumer.text ?? ''}${item.consumer.kind === 'field' ? ` ${item.consumer.ref.startByte}` : ''}` }, item.changes, item.id, item.decides.map((one) => `${one.method} ${one.path}`));
  }
  // A table that is new breaks nobody old, so the schema report does not follow it. Who names it needs the migration first.
  const rules = options.databases ?? STUDIOOS_DATABASES;
  const inside = (database: string, path: string): boolean => rules.some((rule) => rule.database === database && rule.bindings.some((binding) => path.startsWith(binding.sources)));
  const needs: ChangeNeed[] = [];
  const makes: ChangeChains['makes'] = [];
  for (const change of impact.changes) for (const worker of ['base', 'candidate'] as const) {
    const { graph } = options[worker];
    const table = change.kind === 'view-added' ? change.name ?? change.table : change.table;
    // At a commit that has no DDL for it, the name in the statement leads nowhere yet.
    const users = change.kind !== 'table-added' && change.kind !== 'view-added' ? [] : [
      ...graph.usersOf(`${change.kind === 'table-added' ? 'table' : 'view'}:${table}`).results.filter((use) => !use.test).map(({ kind, from, ref }) => ({ kind, from, ref })),
      ...(['reads', 'writes'] as const).flatMap((kind) => graph.unresolved(kind).filter((edge) => edge.label.toLowerCase() === table).map(({ from, ref }) => ({ kind, from, ref }))),
    ];
    for (const use of users) {
      if ((use.kind !== 'reads' && use.kind !== 'writes') || !inside(change.database, use.ref.path)) continue;
      needs.push({ worker, change: change.id, table, symbol: use.from, ref: use.ref });
      if (worker === 'candidate') plant({ worker, class: 'new-use', symbol: use.from, ref: use.ref, text: `${use.kind} ${table}` }, [change.id], null, []);
    }
    for (const [schema, of, column] of lacks(change)) for (const edge of graph.tableHistory(of).results) {
      if (!inside(change.database, edge.ref.path) || (column === null ? edge.kind !== 'creates' : edge.kind !== 'alters' || !['add column', `add column ${column}`].includes((edge.reason ?? '').trim().toLowerCase()))) continue;
      makes.push({ worker, schema, change: change.id, table: of, symbol: edge.from, ref: edge.ref });
    }
  }
  const unfit = await unfitOf(needs, impact, options, rules);
  // The other way round, a column that is new is one that goes away, and the report says who may miss it.
  const added = new Map(impact.changes.filter((change) => ADDED.has(change.kind)).map((change) => [JSON.stringify([change.database, change.kind.replace('added', 'dropped'), change.table, change.name]), change.id]));
  // A rename is a rename in both directions. Only a text that could not be read is asked for, since the first report has the others.
  const renamed = new Map(impact.changes.filter((change) => change.to !== null && (change.kind === 'column-renamed' || change.kind === 'table-renamed')).map((change) => [JSON.stringify(change.kind === 'table-renamed' ? [change.database, change.kind, change.to, change.table] : [change.database, change.kind, change.table, change.to]), change.id]));
  const onOld: ChangeChains['onOld'] = [];
  for (const item of back.findings) {
    const changes = back.changes.flatMap((change) => { const id = item.changes.includes(change.id) ? added.get(JSON.stringify([change.database, change.kind, change.table, change.name])) ?? (item.class === 'unknown' ? renamed.get(JSON.stringify([change.database, change.kind, change.table, change.kind === 'table-renamed' ? change.to : change.name])) : undefined) : undefined; return id ? [id] : []; }).sort();
    // What SQLite refuses on the old schema stands in the first report already.
    if (!changes.length || (item.class !== 'unknown' && (item.class !== 'probable' || item.consumer.kind !== 'field'))) continue;
    const worker = item.worker === 'both' ? 'both' : item.worker === 'base' ? 'candidate' : 'base';
    const entry = { finding: item.id, worker, changes, what: item.what, ref: item.consumer.ref } as const;
    if (item.class === 'unknown') { open.push({ ...entry, class: 'unknown', schema: 'base' }); continue; }
    onOld.push(entry);
    if (worker === 'candidate') plant({ worker, class: 'probable', symbol: item.consumer.symbol, ref: item.consumer.ref, text: `${item.consumer.text ?? ''} ${item.consumer.ref.startByte}` }, changes, null, []);
  }
  // The report does not read a change of the schema in code. One that only makes what is missing there is known from `makes`.
  // Its place has to be the whole text of the finding, so a second statement beside it is still not judged.
  const unjudged = open.map((item) => ({
    ...item,
    itself: item.changes.length > 0 && item.changes.every((id) => makes.some((one) => one.schema === item.schema && one.change === id && one.ref.commit === item.ref.commit && one.ref.path === item.ref.path && one.ref.startByte === item.ref.startByte && one.ref.endByte === item.ref.endByte)),
  }));
  const readNear = ([[impact, 'candidate'], [back, 'base']] as const).flatMap(([report, schema]) => report.gaps.filter((gap) => gap.code === 'not-followed' && NEAR.test(gap.detail)).map((gap) => ({ schema, detail: gap.detail })));

  // --- One request ---------------------------------------------------------
  const requests = new Map<string, RequestReading>();
  const read = async (worker: 'base' | 'candidate', route: Route): Promise<RequestReading> => {
    const id = `${worker} ${route.method} ${route.path}`;
    const known = requests.get(id);
    if (known) return known;
    const side = options[worker];
    const commit = impact[worker].commit;
    const stop = requests.size >= limits.requests ? 'requests' : room <= 0 ? 'hops' : late() ? 'milliseconds' : null;
    const out: RequestReading = { id, worker, commit, method: route.method, path: route.path, route: route.route, hops: [], stages: [], chain: null };
    if (stop) { reached.add(stop); out.stages = REST.map((stage) => ({ stage, state: 'open', hops: [], because: [{ code: 'limit', detail: stop }] })); return out; }
    requests.set(id, out);
    const chain = await evidenceChain({ method: route.method, path: route.path }, { graph: side.graph, source: side.source, clock: options.clock, commit, ...(options.databases ? { databases: options.databases } : {}), ...(options.chain ? { limits: options.chain } : {}) });
    out.chain = chain.digest;
    let cut = false;
    const kept = new Set<string>();
    for (const hop of chain.hops) {
      const stage = STAGE_OF[hop.step];
      if (!stage || (hop.from !== null && hop.from !== 'route' && !kept.has(hop.from))) continue;
      if (room <= 0) { cut = true; reached.add('hops'); continue; }
      room -= 1;
      kept.add(hop.id);
      out.hops.push({ id: hop.id, stage, from: hop.from, edge: hop.edge, symbol: hop.symbol, text: hop.text, ambiguity: hop.ambiguity, ref: hop.ref, ...(hop.sends ? { sends: hop.sends } : {}) });
    }
    out.stages = stagesOf(chain, out, cut);
    return out;
  };

  // --- Walks ---------------------------------------------------------------
  const walks: ChangeWalk[] = [];
  const views = new Map(impact.changes.map((change) => [change.id, change]));
  const sorted = [...seeds.values()].sort((a, b) => RANK.indexOf(a.class) - RANK.indexOf(b.class) || order(`${a.worker} ${a.symbol} ${String(a.ref.startByte).padStart(9, '0')} ${a.text}`, `${b.worker} ${b.symbol} ${String(b.ref.startByte).padStart(9, '0')} ${b.text}`));
  const climbs = new Map<string, Climb>();
  let notFollowed = 0;
  for (const seed of sorted) {
    const commit = impact[seed.worker].commit;
    const from = `${seed.worker} ${seed.symbol}`;
    if (!climbs.has(from)) climbs.set(from, routesFrom(options[seed.worker].graph, seed.symbol, limits));
    const { routes, cut } = climbs.get(from)!;
    if (cut) { reached.add(cut); notFollowed += 1; }
    if (routes.length > limits.fanOut) { reached.add('fanOut'); leftOut += routes.length - limits.fanOut; }
    for (const route of routes.length ? routes.slice(0, limits.fanOut) : [null]) {
      if (walks.length >= limits.walks) { reached.add('walks'); leftOut += 1; continue; }
      const changes = [...seed.changes].sort();
      const hops: ChangeHop[] = changes.map((id) => { const view = views.get(id)!; return { id: `change:${id}`, stage: 'change', from: null, edge: 'changes', symbol: `${view.table}${view.name ? `.${view.name}` : ''}`, text: view.detail, ambiguity: 0, ref: view.definition }; });
      hops.push({ id: 'statement', stage: 'statement', from: hops[0]!.id, edge: 'meets', symbol: seed.symbol, text: seed.class === 'new-use' ? `${seed.symbol.split('#')[1]} ${seed.text}, which is new` : `${seed.symbol.split('#')[1] ?? seed.symbol} ${seed.class === 'definite' ? 'does not fit one of the two schemas' : 'can be refused there, or give something else'}`, ambiguity: 0, ref: seed.ref });
      const stages: StageReading[] = [{ stage: 'statement', state: 'shown', hops: ['statement'], because: [] }];
      let request: RequestReading | null = null;
      if (!route) {
        const users = options[seed.worker].graph.usersOf(seed.symbol).results.some((use) => !use.test);
        stages.push({ stage: 'route', state: 'open', hops: [], because: [cut ? { code: 'limit', detail: cut } : users ? { code: 'no-route', detail: 'the function is used, and no route was reached: a timer, a queue, or a use that was not resolved' } : { code: 'no-caller', detail: 'no use of the function was found outside of tests' }] }, ...REST.map(earlier));
      } else {
        const up: string[] = [];
        for (const [i, step] of route.chain.entries()) { const id = `use:${i}`; hops.push({ id, stage: 'route', from: up.at(-1) ?? 'statement', edge: step.edge, symbol: step.at, text: `${step.at.split('#')[1] ?? step.at} ${step.edge} it`, ambiguity: 0, ref: step.ref }); up.push(id); }
        if (!up.length) up.push('statement');
        request = await read(seed.worker, route);
        const because: StageReason[] = route.chain.some((step) => WEAK.has(step.edge)) ? [{ code: 'by-reference', detail: 'a step names it and does not call it' }] : [];
        const answers = options[seed.worker].graph.route(route.method, route.path).results.map((one) => one.route.id);
        if (new Set(answers).size > 1) because.push({ code: 'several-routes', detail: 'more than one route can answer the address' });
        stages.push({ stage: 'route', state: stateOf(up, because), hops: up, because }, ...request.stages);
      }
      const own = hops.filter((hop) => hop.stage !== 'change').map((hop) => hop.ref.commit).concat(request?.hops.map((hop) => hop.ref.commit) ?? []);
      if (own.some((one) => one !== commit)) throw new AxalError('CHANGE_COMMIT_MIXED', 'the links of one walk cite two commits');
      walks.push({ id: digestOf([seed.worker, seed.symbol, seed.text, changes, route?.method ?? null, route?.path ?? null]).slice(7, 19), changes, findings: [...seed.findings].sort(), class: seed.class, worker: seed.worker, commit, request: request && requests.has(request.id) ? request.id : null, hops, stages, decides: route !== null && seed.decides.has(`${route.method} ${route.path}`), complete: stages.every((stage) => stage.state === 'shown') });
    }
  }

  const stages = Object.fromEntries(CHANGE_STAGES.map((stage) => [stage, { shown: 0, partial: 0, open: 0 }])) as ChangeChains['counts']['stages'];
  const reasons = new Map<string, ChangeChains['counts']['reasons'][number]>();
  for (const walk of walks) for (const stage of walk.stages) {
    stages[stage.stage][stage.state] += 1;
    for (const why of stage.because) if (why.code !== 'earlier-stage') { const key = JSON.stringify([stage.stage, why.code, why.detail]); const known = reasons.get(key); if (known) known.walks += 1; else reasons.set(key, { stage: stage.stage, ...why, walks: 1 }); }
  }
  const complete = walks.filter((walk) => walk.complete).length;
  const met = new Set([...walks.flatMap((walk) => walk.changes), ...unjudged.flatMap((item) => item.changes), ...onOld.flatMap((item) => item.changes), ...impact.findings.flatMap((item) => item.changes)]);
  const body: Omit<ChangeChains, 'digest'> = {
    schemaVersion: CHANGE_CHAINS, repository: impact.repository, base: impact.base.commit, candidate: impact.candidate.commit, impact: digest, back: backDigest,
    requests: [...requests.values()].sort((a, b) => order(a.id, b.id)), walks, unjudged, needs, unfit, onOld, makes, readNear, inSchema, quiet: impact.changes.filter((change) => !met.has(change.id)).map((change) => change.id),
    counts: {
      statements: seeds.size, walks: walks.length, complete, unresolved: walks.length - complete + leftOut, requests: requests.size, completeRequests: [...requests.values()].filter((one) => one.stages.every((stage) => stage.state === 'shown')).length, stages,
      reasons: [...reasons.values()].sort((a, b) => b.walks - a.walks || CHANGE_STAGES.indexOf(a.stage) - CHANGE_STAGES.indexOf(b.stage) || order(a.code + a.detail, b.code + b.detail)),
    },
    limits, reached: [...reached].sort(), leftOut, notFollowed,
  };
  return { ...body, digest: digestOf(body) };
}
/** What the chain says about its own limits holds a number, which would make each of them a reason of its own. */
const LEFT = /were left out (?:by a limit|because of the size)/;
const unique = (list: StageReason[]): StageReason[] => [...new Map(list.map((why) => [`${why.code} ${why.detail}`, why])).values()];
const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The stages of one request, from the answers of its chain. */
function stagesOf(chain: EvidenceChain, reading: RequestReading, cut: boolean): StageReading[] {
  const hops = (stage: ChangeStage): string[] => reading.hops.filter((hop) => hop.stage === stage).map((hop) => hop.id);
  const because = (question: ChainQuestion, code: ReasonCode): StageReason[] => unique(chain.answers.find((answer) => answer.question === question)!.because.map((detail) => (LEFT.test(detail) ? { code: 'limit', detail: `links of the request were left out: ${/further (\w+) link/.exec(detail)?.[1] ?? 'size'}` } : { code, detail })));
  const limit: StageReason[] = cut ? [{ code: 'limit', detail: 'hops' }] : [];
  // Middleware runs before the handler, and does not say by itself that it refuses anybody.
  const guards = reading.hops.filter((hop) => hop.stage === 'guard' && hop.edge === 'guards').map((hop) => hop.id);
  const action = hops('action');
  const page = hops('page');
  // A component that sends the request itself is client and action in one.
  const client = hops('client').length ? hops('client') : action;
  // One question of the chain covers three stages here, so each doubt goes to the stage it is about.
  const doubts = because('action', 'client-open');
  const about = (why: StageReason): ChangeStage => (/out: page$/.test(why.detail) ? 'page' : /out: action$|^the page that uses/.test(why.detail) ? 'action' : 'client');
  const [open, unshown, hidden] = (['client', 'action', 'page'] as const).map((stage) => doubts.filter((why) => about(why) === stage)) as [StageReason[], StageReason[], StageReason[]];
  const missing = (list: string[], reason: StageReason): StageReason[] => (list.length ? [] : [reason]);
  const parts: [ChangeStage, string[], StageReason[]][] = [
    ['guard', guards, because('authorization', 'guard-open')],
    ['client', client, client.length ? open : [{ code: 'no-client', detail: open.find((why) => why.code !== 'limit')?.detail ?? 'no request of the frontend was found' }]],
    ['action', action, client.length ? [...unshown.filter((why) => why.code === 'limit'), ...missing(action, { code: 'no-action', detail: 'nothing was found that uses the client method' })] : earlier('action').because],
    ['page', page, action.length ? [...hidden, ...missing(page, { code: 'no-page', detail: 'no address of the browser app was found that shows it' })] : earlier('page').because],
    ['test', hops('test'), because('tests', 'test-open')],
  ];
  return parts.map(([stage, list, why]) => ({ stage, hops: list, because: [...why, ...(why.some((one) => one.code === 'earlier-stage') ? [] : limit)], state: stateOf(list, [...why, ...limit]) }));
}

const ADDED = new Set<string>(['table-added', 'column-added', 'view-added']);
/** How the schema report says that it did not look at every read of a column. Its other gap of that code is about routes, which are followed here. */
const NEAR = /read of a row was followed only near its query/;
/** What a schema does not have because of a change: a table, or a column of it. */
function lacks({ kind, table, name, to }: SchemaImpact['changes'][number]): ['base' | 'candidate', string, string | null][] {
  switch (kind) {
    case 'table-added': return [['base', table, null]];
    case 'table-dropped': return [['candidate', table, null]];
    case 'table-renamed': return [['base', to!, null], ['candidate', table, null]];
    case 'column-added': return [['base', table, name]];
    case 'column-dropped': return [['candidate', table, name]];
    case 'column-renamed': return [['base', table, to], ['candidate', table, name]];
    default: return [];
  }
}

/**
 * Statements that name a new table or view, and were not shown to fit it. The schema is replayed from the migrations that touch
 * what the statement names. A fault found that way is not called certain, because other migrations were left out.
 */
async function unfitOf(needs: ChangeNeed[], impact: SchemaImpact, options: ChangeOptions, rules: readonly DatabaseRule[]): Promise<ChangeNeed[]> {
  const texts = new Map<string, string>();
  const load = async (side: ChangeSide, refs: SourceRef[]): Promise<void> => { const ids = [...new Set(refs.map((ref) => ref.blob))].filter((id) => !texts.has(id)).sort(); if (ids.length) await side.source.readBlobs(ids, (id, content) => { texts.set(id, content.toString('utf8')); }); };
  for (const worker of ['base', 'candidate'] as const) await load(options[worker], needs.filter((need) => need.worker === worker).map((need) => need.ref));
  const changes = new Map(impact.changes.map((change) => [change.id, change]));
  const { graph } = options.candidate;
  const fits = async (need: ChangeNeed): Promise<boolean> => {
    const sql = wholeText(texts.get(need.ref.blob) ?? '', need.ref);
    const change = changes.get(need.change)!;
    const rule = rules.find((one) => one.database === change.database);
    if (sql === null || !rule) return false;
    const files = new Map([[change.definition.path, change.definition]]);
    const asked = new Set<string>();
    // A table that is made from a query has the columns of the tables in that query.
    await load(options.candidate, [change.definition]);
    const sources = [...texts.get(change.definition.blob)!.matchAll(/\b(?:from|join)\s+["'`[]?(\w+)/gi)].map((match) => match[1]!.toLowerCase());
    for (;;) {
      await load(options.candidate, [...files.values()]);
      const { schema } = replaySchema(rule, [...files].map(([path, ref]) => ({ path, text: texts.get(ref.blob)! })));
      const check = checkStatement(sql, schema);
      const names = new Set([need.table, ...sources, ...check.tables.map((one) => one.name), ...check.problems.flatMap((one) => [...(one.table === null ? [] : [one.table]), ...(one.among ?? [])])]);
      const more = [...names].filter((name) => !asked.has(name));
      if (!more.length) return !check.problems.length && !check.unread.length && !check.partial && !check.computed;
      for (const name of more) { asked.add(name); for (const { kind, ref } of graph.tableHistory(name).results) if (kind !== 'reads' && kind !== 'writes' && (ref.path.startsWith(`${rule.migrations}/`) || ref.path === rule.baseline?.path)) files.set(ref.path, ref); }
    }
  };
  const out: ChangeNeed[] = [];
  for (const need of needs) if (!(await fits(need))) out.push(need);
  return out;
}
/** The text of the string in which a name stands. Null when it is joined to other text. */
function wholeText(text: string, ref: SourceRef): string | null {
  const at = Buffer.from(text).subarray(0, ref.startByte).toString().length;
  const file = ts.createSourceFile(ref.path, text, ts.ScriptTarget.Latest, true);
  let found: ts.Node | null = null;
  const walk = (node: ts.Node): void => { if (at < node.getStart(file) || at >= node.getEnd()) return; found = node; ts.forEachChild(node, walk); };
  ts.forEachChild(file, walk);
  const node = found as ts.Node | null;
  return node && ts.isStringLiteralLike(node) && !ts.isBinaryExpression(node.parent) && !ts.isTemplateSpan(node.parent) && !ts.isArrayLiteralExpression(node.parent) ? node.text : null;
}

/** Uses from a function up to the routes that lead to it, breadth first. The schema report stops at 40 routes and does not say of which statement. */
function routesFrom(graph: Graph, symbol: string, limits: ChangeLimits): Climb {
  let served = SERVED.get(graph);
  if (!served) { served = new Map(); for (const end of graph.endpoints('/', 1_000_000).results) served.set(end.route, [...(served.get(end.route) ?? []), { method: end.method, path: end.path }]); SERVED.set(graph, served); }
  const chains = new Map<string, Route['chain']>([[symbol, []]]);
  const routes: Route[] = [];
  let cut: Climb['cut'] = null;
  const above = (id: string): SymbolUse[] => {
    const users = graph.usersOf(id);
    if (users.truncated) cut = 'symbols';
    return users.results.filter((use) => !use.test && use.from.includes('#'));
  };
  const arrive = (id: string): boolean => { for (const end of served.get(id) ?? []) routes.push({ ...end, route: id, chain: chains.get(id)! }); return id.includes('#route:'); };
  let level = [symbol];
  for (let step = 0; step < limits.depth && level.length; step += 1) {
    const next: string[] = [];
    for (const id of level) if (!arrive(id)) for (const use of above(id)) {
      if (chains.has(use.from)) continue;
      if (chains.size >= limits.symbols) { cut = 'symbols'; continue; }
      chains.set(use.from, [...chains.get(id)!, { at: use.from, edge: use.kind, ref: use.ref }]);
      next.push(use.from);
    }
    level = next;
  }
  for (const id of level) if (!arrive(id) && above(id).some((use) => !chains.has(use.from))) cut ??= 'depth';
  return { routes: routes.sort((a, b) => order(`${a.path} ${a.method}`, `${b.path} ${b.method}`)), cut };
}
const SERVED = new WeakMap<Graph, Map<string, { method: string; path: string }[]>>();

/** Checks a record that came from somewhere else before it is used. */
export function assertChangeChains(chains: ChangeChains): void {
  const fail = (why: string): never => { throw new AxalError('CHANGE_CHAINS_INVALID', why); };
  const { digest, ...body } = chains;
  if (chains.schemaVersion !== CHANGE_CHAINS) fail('another schema version');
  if (digestOf(body) !== digest) fail('the digest does not fit');
  const requests = new Map(chains.requests.map((one) => [one.id, one]));
  for (const walk of chains.walks) {
    const request = walk.request === null ? null : requests.get(walk.request);
    if (request === undefined || (request && (request.commit !== walk.commit || request.worker !== walk.worker))) fail(`${walk.id} ends in a request that is not of its commit`);
    if (walk.hops.some((hop) => hop.stage !== 'change' && hop.ref.commit !== walk.commit) || request?.hops.some((hop) => hop.ref.commit !== walk.commit)) fail(`${walk.id} cites two commits`);
    if (walk.complete && walk.stages.some((stage) => !stage.hops.length || stage.because.length)) fail(`${walk.id} is complete without proof`);
  }
}
