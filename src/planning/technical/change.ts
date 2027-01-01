/**
 * An implementation brief for a schema change (#28, #98). Every section comes from evidence: the schema report, the walks from
 * each statement to the page, and for an incident the causal answer. It is about the declared schema and the source text.
 * What production holds is not known here, and no sentence says that something is safe.
 */
import { AxalError, digestOf } from '#shared';
import type { SourceRef } from '../../mirror/index.ts';
import type { FindingClass, SchemaChangeKind, SchemaImpact } from '../../graph/index.ts';
import type { CausalAnswer } from '../../diagnosis/index.ts';
import { assertChangeChains, CHANGE_STAGES, type ChangeChains, type ChangeWalk, type TestSends } from '../../workflows/map/index.ts';
import { assertCausal, causesFrom, type BriefCause } from './causes.ts';

export const CHANGE_BRIEF = 'axal.change-brief/1' as const;
/** `shown`: the source text gives it. `possible`: it can happen, or two things only stand near each other. `unknown`: nobody can say from what was read. */
export type EvidenceKind = 'shown' | 'possible' | 'unknown';
export type Verdict = 'breaks' | 'at-risk' | 'fits' | 'not-known';
export interface Compatibility { worker: 'old' | 'new'; schema: 'old' | 'new'; verdict: Verdict; evidence: EvidenceKind; because: string[] }
export type RolloutOrder = 'none-needed' | 'migration-first' | 'worker-first' | 'in-steps' | 'blocked' | 'not-known';
export interface RolloutStep { id: string; title: string; dependsOn: string[]; because: string; /** The step is done when this was seen. */ proof: string }
export type SchemaUndo = 'can-stay' | 'cannot-stay' | 'data-is-lost' | 'rename-back' | 'make-again' | 'not-known';
export interface ChangeRisk { text: string; evidence: EvidenceKind; basis: 'schema' | 'guard' | 'rollback' | 'reach' | 'gap' | 'incident'; refs: SourceRef[] }
export interface AffectedPart { kind: 'table' | 'function' | 'route' | 'guard' | 'client' | 'component' | 'page'; name: string; why: string; evidence: EvidenceKind; ref: SourceRef }
export interface ChangeBrief {
  schemaVersion: typeof CHANGE_BRIEF; repository: string; base: string; candidate: string;
  madeFrom: { impact: string; chains: string; causal: string | null };
  changes: { id: string; kind: SchemaChangeKind; detail: string; ref: SourceRef }[];
  dependencies: { parts: AffectedPart[]; /** All of them by kind, listed or not. */ counts: Record<AffectedPart['kind'], number>; notListed: number };
  compatibility: Compatibility[];
  rollout: { order: RolloutOrder; evidence: EvidenceKind; steps: RolloutStep[] };
  rollback: {
    /** Putting back the code of the Worker never takes back a migration. */
    workerUndoesSchema: false;
    beforeMigration: { evidence: EvidenceKind; text: string };
    afterMigration: { verdict: Verdict; evidence: EvidenceKind; text: string };
    schema: { change: string; undo: SchemaUndo; evidence: EvidenceKind; text: string; ref: SourceRef }[];
  };
  tests: { first: { path: string; why: string[]; ref: SourceRef | null }[]; others: number; write: string[]; /** Tests to write that are not listed. */ writeNotListed: number; scope: 'full-suite'; maySkip: false };
  risks: ChangeRisk[];
  risksNotListed: number;
  causes: BriefCause[];
  chains: ChangeChains['counts'] & { leftOut: number; notFollowed: number };
  unknowns: string[];
  requiresHumanReview: true;
  digest: string;
}
export interface ChangeBriefInput { impact: SchemaImpact; chains: ChangeChains; /** The answer of `explainFailure` for an incident of the new release. */ causal?: CausalAnswer }

const SHOWN = { parts: 60, tests: 25, write: 20, refs: 5, risks: 40, why: 3, reasons: 15 };
/** The old Worker, and what it stored, can miss something afterwards. */
const TAKES = new Set<SchemaChangeKind>(['table-dropped', 'table-renamed', 'column-dropped', 'column-renamed', 'type-changed', 'not-null-added', 'default-removed', 'unique-added', 'unique-dropped', 'foreign-key-added', 'foreign-key-changed', 'view-dropped', 'view-changed', 'trigger-added', 'trigger-changed', 'trigger-dropped']);
/** Gaps that leave the schema itself open, and not only a use of it. */
const BLIND = new Set(['unsupported-sql', 'baseline-unknown', 'does-not-apply']);
/** Gaps after which an existing database can differ from the files. */
const DRIFT = new Set(['modified-migration', 'removed-migration', 'unordered-migration', 'duplicate-sequence']);
const WEAKER: EvidenceKind[] = ['shown', 'possible', 'unknown'];
const weakest = (...kinds: EvidenceKind[]): EvidenceKind => WEAKER[Math.max(...kinds.map((kind) => WEAKER.indexOf(kind)))]!;
const many = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`;
const nameOf = (symbol: string): string => symbol.split('#')[1] ?? symbol;

export function changeBrief({ impact, chains, causal }: ChangeBriefInput): ChangeBrief {
  const { digest, ...rest } = impact;
  if (digestOf(rest) !== digest) throw new AxalError('BRIEF_INPUT_INVALID', 'the schema report does not match its digest');
  assertChangeChains(chains);
  if (chains.impact !== digest || chains.base !== impact.base.commit || chains.candidate !== impact.candidate.commit) throw new AxalError('BRIEF_COMMIT_MISMATCH', 'the walks were made from another schema report');
  if (causal) assertCausal(causal, { repository: impact.repository, commit: impact.candidate.commit });

  const compatibility = compatibilityOf(impact, chains);
  const at = (worker: 'old' | 'new', schema: 'old' | 'new'): Compatibility => compatibility.find((one) => one.worker === worker && one.schema === schema)!;
  const rollout = rolloutOf(impact, at);
  const applies = !impact.gaps.some((gap) => gap.code === 'does-not-apply');
  const causes = causal ? causesFrom(causal) : [];
  const parts = partsOf(impact, chains);
  const tests = testsOf(impact, chains);
  const back = at('old', 'new');
  const rollback: ChangeBrief['rollback'] = {
    workerUndoesSchema: false,
    beforeMigration: { evidence: at('old', 'old').evidence, text: `Until the migration is applied, putting back the old Worker is enough to be where the release began, because the schema has not changed.${at('old', 'old').verdict === 'breaks' ? ' By its source, the old Worker does not fit that schema either.' : ''}` },
    afterMigration: {
      verdict: back.verdict, evidence: back.evidence,
      text: `Putting back the old Worker does not undo the migration. ${{
        breaks: 'It would run on the new schema, and statements of it fail there. Bring the schema forward, or keep the new Worker.',
        'at-risk': 'It would run on the new schema. Nothing was shown to fail there. Something can fail or give another result.',
        fits: 'It would run on the new schema, and no statement was found that meets the change. That does not prove that none does.',
        'not-known': applies ? 'Whether it can run on the new schema is not known.' : 'The migration does not apply as it is written, so there is no new schema that could be judged.',
      }[back.verdict]}`,
    },
    schema: impact.changes.map((change) => ({ change: change.id, ...undoOf(change, impact), ref: change.definition })),
  };
  const unknowns = unique([
    'What production holds is not known: which migrations it has run, its rows, and which Worker answers now.',
    ...impact.gaps.map((gap) => `${gap.code}: ${gap.detail}`),
    ...(chains.unjudged.length ? [`${many(chains.unjudged.length, 'finding')} could not be judged, so no walk starts from ${chains.unjudged.length === 1 ? 'it' : 'them'}.`] : []),
    ...(impact.untold.length ? [`${many(impact.untold.length, 'call')} of prepare or exec ${impact.untold.length === 1 ? 'has' : 'have'} SQL that was not read. A statement that is run in another way than by these two is not seen at all.`] : []),
    ...(chains.inSchema.length ? [`${many(chains.inSchema.length, 'finding')} in a view, a trigger or a migration: what reads or fires it was not followed.`] : []),
    ...(chains.quiet.length ? [`No statement was found that meets ${many(chains.quiet.length, 'change')}. That does not prove that none does.`] : []),
    ...(chains.leftOut ? [`${many(chains.leftOut, 'walk')} left out by a limit (${chains.reached.join(', ')}).`] : []),
    ...(chains.notFollowed ? [`The uses of ${many(chains.notFollowed, 'statement')} were not followed to the end. More routes can lead there than were counted.`] : []),
    ...(causal?.next ? [`The cause is open. Read ${causal.next.what}.`] : []),
  ]);
  const body: Omit<ChangeBrief, 'digest'> = {
    schemaVersion: CHANGE_BRIEF, repository: impact.repository, base: impact.base.commit, candidate: impact.candidate.commit, madeFrom: { impact: digest, chains: chains.digest, causal: causal?.digest ?? null },
    changes: impact.changes.map(({ id, kind, detail, definition }) => ({ id, kind, detail, ref: definition })),
    dependencies: parts, compatibility, rollout, rollback, tests, ...risksOf(impact, chains, rollback, causes), causes, chains: { ...chains.counts, leftOut: chains.leftOut, notFollowed: chains.notFollowed }, unknowns, requiresHumanReview: true,
  };
  return { ...body, digest: digestOf(body) };
}
const unique = <T>(values: T[]): T[] => [...new Set(values)];

type Finding = SchemaImpact['findings'][number];
/** A statement of the migration that the rows of the database, or an option of it, can stop. It says nothing about a Worker. */
const byRows = (item: Finding): boolean => item.class === 'probable' && item.consumer.kind === 'migration';
/** Whether a statement in the source of the Worker makes everything that is missing there. Whether it runs first is not known. */
const madeBy = (chains: ChangeChains, worker: 'base' | 'candidate', schema: 'base' | 'candidate', changes: readonly string[]): boolean => changes.length > 0 && changes.every((id) => chains.makes.some((one) => one.worker === worker && one.schema === schema && one.change === id));
const madeFor = (chains: ChangeChains, item: Finding): boolean => (item.worker === 'both' ? (['base', 'candidate'] as const) : [item.worker]).every((worker) => madeBy(chains, worker, item.schema, item.changes));

/** The schema report says it of a new statement too, and the walks have said it already: the table is new, or it was not shown to fit it. */
const saidBefore = (chains: ChangeChains, item: Finding): boolean => item.changes.length === 0 && item.consumer.kind === 'statement' && (item.schema === 'base' ? chains.needs : chains.unfit).some((need) => need.worker === item.worker && need.symbol === item.consumer.symbol && need.ref.path === item.consumer.ref.path && need.ref.startByte < item.consumer.ref.endByte && item.consumer.ref.startByte < need.ref.endByte);

/**
 * The four combinations of the schema report, with what it leaves out: a new table that is needed already, SQL that nobody
 * could read, and reads that were not looked up. `fits` only says that nothing was found, so it is `shown` only when nothing changes.
 */
function compatibilityOf(impact: SchemaImpact, chains: ChangeChains): Compatibility[] {
  const blind = impact.gaps.filter((gap) => BLIND.has(gap.code));
  const drift = impact.gaps.filter((gap) => DRIFT.has(gap.code));
  return impact.combinations.map((one): Compatibility => {
    const [worker, schema] = [one.worker, one.schema].map((side) => (side === 'base' ? 'old' : 'new')) as ['old' | 'new', 'old' | 'new'];
    const here = <T extends { worker: string }>(list: readonly T[]): T[] => list.filter((item) => item.worker === one.worker || item.worker === 'both');
    const list = here(impact.findings).filter((item) => item.schema === one.schema && !saidBefore(chains, item));
    const count = (cls: FindingClass): number => list.filter((item) => item.class === cls && !byRows(item)).length;
    const made = list.filter((item) => item.class === 'definite' && madeBy(chains, one.worker, one.schema, item.changes)).length;
    const refused = count('definite') - made;
    const needed = schema === 'old' ? here(chains.needs) : [];
    const [later, needs] = [true, false].map((itself) => unique(needed.filter((need) => madeBy(chains, one.worker, one.schema, [need.change]) === itself).map((need) => `${need.symbol} ${need.table}`)).length) as [number, number];
    const missed = count('probable') + (schema === 'old' ? here(chains.onOld).length : 0);
    const texts = here(chains.unjudged).filter((item) => item.schema === one.schema && item.class === 'unknown');
    const own = texts.filter((item) => item.itself).length;
    const unjudged = texts.length - own;
    // A migration that stops half way leaves a schema that neither Worker was checked on.
    const stops = schema === 'new' ? impact.findings.filter(byRows).length : 0;
    const unfit = schema === 'new' ? new Set(here(chains.unfit).map((need) => `${need.symbol} ${need.ref.startByte}`)).size : 0;
    const untold = impact.untold.filter((item) => item.worker === one.worker && item.schemas.includes(one.schema)).length;
    const near = chains.readNear.filter((gap) => gap.schema === one.schema);
    // The new Worker was written for a migration that could not be read, so what it needs from it is not known either.
    const unread = schema === 'new' || worker === 'new' ? blind.length : 0;
    const because = [
      ...(refused ? [`${many(refused, 'finding')} that SQLite refuses`] : []),
      ...(needs ? [`${many(needs, 'function')} of the ${worker} Worker name${needs === 1 ? 's' : ''} a table or view that only the new schema has`] : []),
      ...(made + later ? [`${many(made + later, 'place')} that fail${made + later === 1 ? 's' : ''} unless the Worker first makes what is missing. Its source has a statement that does, and whether it runs before was not followed`] : []),
      ...(missed ? [`${many(missed, 'finding')} that can be refused, or give another result`] : []),
      ...(own ? [`${many(own, 'statement')} by which the Worker itself makes what that schema lacks`] : []),
      ...(stops ? [`${many(stops, 'statement')} of the migrations that SQLite refuses or takes by the rows and options of the database`] : []),
      ...(unjudged ? [`${many(unjudged, 'statement')} or field reads whose text does not say whether they meet the change`] : []),
      ...(unfit ? [`${many(unfit, 'statement')} on a new table or view that ${unfit === 1 ? 'was' : 'were'} not shown to fit it`] : []),
      ...(untold ? [`${many(untold, 'call')} of prepare or exec whose SQL text was not read`] : []),
      ...(near.length ? ['reads of a column whose name many tables have, which were looked up only near the query'] : []),
      ...(unread ? [`${many(unread, 'part')} of the migrations could not be read or does not apply`] : []),
      ...(schema === 'new' && drift.length ? [`${many(drift.length, 'migration')} edited, removed or out of order, so an existing database may differ from the files`] : []),
    ];
    if (refused || needs) return { worker, schema, verdict: 'breaks', evidence: 'shown', because };
    if (unread) return { worker, schema, verdict: 'not-known', evidence: 'unknown', because };
    if (unjudged || unfit || untold || near.length) return { worker, schema, verdict: 'at-risk', evidence: 'unknown', because };
    if (made + later + missed + own + stops) return { worker, schema, verdict: 'at-risk', evidence: 'possible', because };
    return { worker, schema, verdict: 'fits', evidence: impact.changes.length || drift.length ? 'possible' : 'shown', because: [...because, impact.changes.length ? 'no statement was found that meets the change' : 'the declared schema is the same'] };
  });
}

function rolloutOf(impact: SchemaImpact, at: (worker: 'old' | 'new', schema: 'old' | 'new') => Compatibility): ChangeBrief['rollout'] {
  const [oldNew, newOld, both] = [at('old', 'new'), at('new', 'old'), at('new', 'new')];
  const say = (one: Compatibility): string => `The ${one.worker} Worker on the ${one.schema} schema: ${one.verdict} (${one.evidence}). ${one.because.join('; ')}.`;
  const migrate = (dependsOn: string[], because: string): RolloutStep => ({ id: 'migration', title: 'Apply the migration', dependsOn, because, proof: 'The ledger of the database lists the migration, and the Worker that is live still answers its requests.' });
  const deploy = (dependsOn: string[], because: string): RolloutStep => ({ id: 'worker', title: 'Deploy the new Worker', dependsOn, because, proof: 'Every host reports the new commit, and no old Worker answers any more.' });
  const settle = (evidence: EvidenceKind): RolloutStep[] => (evidence === 'unknown' ? [{ id: 'settle', title: 'Read the findings that could not be judged', dependsOn: [], because: 'The order rests on statements or reads that could not be judged.', proof: 'A person has settled each of them, or has run both Workers on a copy with both schemas.' }] : []);
  const wait = (evidence: EvidenceKind): string[] => settle(evidence).map((step) => step.id);
  if (both.verdict === 'breaks') return { order: 'blocked', evidence: 'shown', steps: [{ id: 'repair', title: 'Repair the change before any release', dependsOn: [], because: say(both), proof: 'The schema report has no definite finding for the new Worker on the new schema.' }] };
  if (both.verdict === 'not-known' || oldNew.verdict === 'not-known') return { order: 'not-known', evidence: 'unknown', steps: [{ id: 'read', title: 'Read the SQL that the tool could not read, and try it on a copy', dependsOn: [], because: say(oldNew), proof: 'It is known what the migration does to each table, and both Workers were run on the result.' }] };
  if (!impact.changes.length) return { order: 'none-needed', evidence: weakest(both.evidence, oldNew.evidence), steps: [] };
  if (oldNew.verdict === 'breaks' && newOld.verdict === 'breaks') return {
    order: 'in-steps', evidence: 'unknown', steps: [
      { id: 'rehearse', title: 'Verify the intermediate schemas and rollback on a disposable copy', dependsOn: [], because: `${say(oldNew)} ${say(newOld)} The proposed intermediate releases have separate contracts.`, proof: 'Tests exercise each live Worker and its rollback target on each intermediate schema. A restore and row reconciliation are rehearsed before any destructive step.' },
      { id: 'expand', title: 'Release 1: add the new shape beside the old one, copy the rows, and write both', dependsOn: ['rehearse'], because: 'Keep both read shapes available while the backfill and dual writes are checked.', proof: 'Backfill is replayable and both shapes reconcile by key, values and counts, including interrupted and retried writes.' },
      { id: 'switch', title: 'Release 2: read the new shape', dependsOn: ['expand'], because: 'Keep the earlier shape available during the rollback window.', proof: 'Every host reports this release. The earlier Worker can still read current values on the expanded schema.' },
      { id: 'contract', title: 'Release 3: remove the old shape', dependsOn: ['switch'], because: 'Removal ends the rollback window for Workers that still use the old shape.', proof: 'Every supported Worker and rollback target fits the final schema. A verified restore or forward recovery plan covers committed writes.' },
    ],
  };
  const takes = impact.changes.some((change) => TAKES.has(change.kind));
  // When both would do, what takes something away waits until nobody can miss it.
  if (oldNew.verdict === 'breaks' || (newOld.verdict !== 'breaks' && takes)) {
    const evidence = weakest(newOld.evidence, both.evidence);
    return { order: 'worker-first', evidence, steps: [...settle(evidence), deploy(wait(evidence), say(newOld)), { ...migrate(['worker'], say(oldNew)), title: 'Apply the migration in a later release, when no old Worker is left' }] };
  }
  const evidence = weakest(oldNew.evidence, both.evidence);
  return { order: 'migration-first', evidence, steps: [...settle(evidence), migrate(wait(evidence), say(oldNew)), deploy(['migration'], say(newOld))] };
}

function undoOf({ id, kind }: SchemaImpact['changes'][number], impact: SchemaImpact): { undo: SchemaUndo; evidence: EvidenceKind; text: string } {
  if (impact.gaps.some((gap) => BLIND.has(gap.code))) return { undo: 'not-known', evidence: 'unknown', text: 'Part of the migration could not be read or does not apply, so how to undo it is not known.' };
  if (kind === 'column-dropped' || kind === 'table-dropped') return { undo: 'data-is-lost', evidence: 'shown', text: 'Another migration can bring back the shape and not the values. Those need a copy made before. Whether there is one is not known here.' };
  if (kind === 'column-renamed' || kind === 'table-renamed') return { undo: 'rename-back', evidence: 'possible', text: 'A new migration can rename it back. Until then each Worker that uses the other name fails.' };
  if (/^(?:table|column|index|view)-added$/.test(kind)) {
    const met = impact.findings.filter((item) => item.schema === 'candidate' && item.worker !== 'candidate' && item.changes.includes(id));
    if (met.some((item) => item.class === 'definite')) return { undo: 'cannot-stay', evidence: 'shown', text: 'The old Worker has statements that fail on it, so putting that Worker back is not enough. Bring the schema forward so that both can use it.' };
    if (met.length) return { undo: 'not-known', evidence: 'unknown', text: 'The old Worker has statements that can meet it, so whether it can stay when that Worker is put back is not known.' };
    return { undo: 'can-stay', evidence: 'possible', text: 'It can stay when the Worker is put back. Removing it later loses what was written into it.' };
  }
  if (/^(?:index|view|trigger|unique)-/.test(kind)) return { undo: 'make-again', evidence: 'possible', text: 'A new migration can put back the earlier definition. Rows that were written, refused or changed in between are not undone.' };
  return { undo: 'not-known', evidence: 'unknown', text: 'SQLite needs a rebuild of the table to undo it, and whether the present rows fit the earlier definition is not known.' };
}

const strength = (walk: ChangeWalk): EvidenceKind => (walk.class === 'probable' ? 'possible' : 'shown');
function partsOf(impact: SchemaImpact, chains: ChangeChains): ChangeBrief['dependencies'] {
  const found = new Map<string, AffectedPart>();
  const add = (part: AffectedPart): void => { const key = `${part.kind} ${part.name}`; const known = found.get(key); if (!known || WEAKER.indexOf(part.evidence) < WEAKER.indexOf(known.evidence)) found.set(key, part); };
  for (const change of impact.changes) add({ kind: 'table', name: change.table, why: change.detail, evidence: 'shown', ref: change.definition });
  const requests = new Map(chains.requests.map((one) => [one.id, one]));
  for (const walk of chains.walks) {
    const evidence = strength(walk);
    const statement = walk.hops.find((hop) => hop.id === 'statement')!;
    add({ kind: 'function', name: statement.symbol, why: statement.text, evidence, ref: statement.ref });
    const request = walk.request === null ? null : requests.get(walk.request)!;
    if (!request) continue;
    // A link that something could still change is no stronger than `possible`.
    const of = (stage: string): EvidenceKind => weakest(evidence, walk.stages.find((one) => one.stage === stage)!.state === 'shown' ? 'shown' : 'possible');
    add({ kind: 'route', name: `${request.method} ${request.path}`, why: `it leads to ${nameOf(statement.symbol)}`, evidence: of('route'), ref: walk.hops.at(-1)!.ref });
    for (const hop of request.hops) {
      const kind = ({ guard: 'guard', client: 'client', action: 'component', page: 'page' } as const)[hop.stage as string];
      if (kind && (kind !== 'guard' || hop.id.startsWith('guard:'))) add({ kind, name: kind === 'page' ? hop.id.slice(5) : kind === 'guard' ? hop.text : hop.symbol, why: `${request.method} ${request.path}: ${hop.text}`, evidence: of(hop.stage), ref: hop.ref });
    }
  }
  const kinds: AffectedPart['kind'][] = ['table', 'function', 'route', 'guard', 'client', 'component', 'page'];
  const all = [...found.values()].sort((a, b) => WEAKER.indexOf(a.evidence) - WEAKER.indexOf(b.evidence) || (a.name < b.name ? -1 : 1));
  const counts = Object.fromEntries(kinds.map((kind) => [kind, all.filter((part) => part.kind === kind).length])) as Record<AffectedPart['kind'], number>;
  // Each kind keeps some room, so that many functions do not hide the pages.
  const share = Math.floor(SHOWN.parts / kinds.length);
  const parts = kinds.flatMap((kind) => all.filter((part) => part.kind === kind).slice(0, share));
  return { parts, counts, notListed: all.length - parts.length };
}

/** What a test has to do to be listed for a request. One that names no method, is skipped or only imports the route shows nothing about it. */
const COVERS = new Set<TestSends | undefined>(['refusal', 'answer', 'request']);
function testsOf(impact: SchemaImpact, chains: ChangeChains): ChangeBrief['tests'] {
  const requests = new Map(chains.requests.map((one) => [one.id, one]));
  const list = new Map<string, { path: string; why: Set<string>; ref: SourceRef | null; score: number }>();
  const add = (path: string, why: string, ref: SourceRef | null, score: number): void => { const known = list.get(path) ?? { path, why: new Set<string>(), ref, score: 0 }; known.why.add(why); known.score = Math.max(known.score, score); list.set(path, known); };
  const write = new Set<string>();
  for (const walk of chains.walks) {
    const request = walk.request === null ? null : requests.get(walk.request)!;
    if (!request) continue;
    const name = `${request.method} ${request.path}`;
    // Only the old Worker is read at the base commit, and its tests are not those that will run.
    if (walk.worker === 'candidate') for (const hop of request.hops) if (hop.stage === 'test' && COVERS.has(hop.sends)) add(hop.symbol, `${name}: ${hop.text}${walk.decides ? '. A guard of that request rests on the change' : ''}`, hop.ref, (walk.decides ? 4 : 0) + (walk.class === 'probable' ? 0 : 2) + (hop.sends === 'refusal' ? 1 : 0) + 1);
    if (walk.worker === 'candidate' && request.stages.find((stage) => stage.stage === 'test')!.state !== 'shown') write.add(`Send ${name} on the new schema, and expect one refusal. No test was found that shows both.`);
  }
  const ranks = new Map(impact.tests.first.map((test) => [test.path, test.rank]));
  for (const test of impact.tests.first) add(test.path, test.reasons[0]?.text ?? test.evidence, test.reasons[0]?.chain.at(-1)?.ref ?? null, 0);
  const texts = [...write].sort();
  const sorted = [...list.values()].sort((a, b) => b.score - a.score || (ranks.get(a.path) ?? Infinity) - (ranks.get(b.path) ?? Infinity) || (a.path < b.path ? -1 : 1));
  const first = sorted.slice(0, SHOWN.tests).map(({ path, why, ref }) => ({ path, why: [...[...why].slice(0, SHOWN.why), ...(why.size > SHOWN.why ? [`and ${many(why.size - SHOWN.why, 'more reason')}`] : [])], ref }));
  return { first, others: sorted.length - first.length + impact.tests.others, write: texts.slice(0, SHOWN.write), writeNotListed: Math.max(0, texts.length - SHOWN.write), scope: 'full-suite', maySkip: false };
}

const LATER: [EvidenceKind, string] = ['possible', 'SQLite refuses it unless the Worker has made what is missing. Its source has a statement that does, and whether it runs before was not followed'];
function risksOf(impact: SchemaImpact, chains: ChangeChains, rollback: ChangeBrief['rollback'], causes: BriefCause[]): Pick<ChangeBrief, 'risks' | 'risksNotListed'> {
  const out: ChangeRisk[] = [];
  const refs = (list: { ref: SourceRef }[]): SourceRef[] => list.slice(0, SHOWN.refs).map((one) => one.ref);
  const sides = { base: 'old', candidate: 'new', both: 'old and new' };
  const kinds: Record<FindingClass, [EvidenceKind, string]> = { definite: ['shown', 'SQLite refuses it'], probable: ['possible', 'it can be refused, or give another result'], unknown: ['unknown', 'the text does not say whether it meets the change'], unsupported: ['unknown', 'the change could not be read'] };
  const groups = new Map<string, SchemaImpact['findings']>();
  const stops = impact.findings.filter(byRows);
  if (stops.length) out.push({ text: `${many(stops.length, 'statement')} of the migrations: the rows of the database, or an option of it, decide whether SQLite refuses. Then the migration stops there.`, evidence: 'possible', basis: 'schema', refs: refs(stops.map((item) => item.consumer)) });
  for (const item of impact.findings) if (!byRows(item) && !saidBefore(chains, item)) { const key = JSON.stringify([item.class, item.worker, item.schema, item.class === 'definite' && madeFor(chains, item)]); groups.set(key, [...(groups.get(key) ?? []), item]); }
  for (const worker of ['candidate', 'base'] as const) {
    const list = impact.untold.filter((item) => item.worker === worker);
    if (list.length) out.push({ text: `${many(list.length, 'call')} of prepare or exec in the ${sides[worker]} Worker: the SQL text was not read, so nothing was compared for ${list.length === 1 ? 'it' : 'them'}.`, evidence: 'unknown', basis: 'schema', refs: refs(list) });
  }
  for (const list of groups.values()) { const [{ class: cls, worker, schema }] = list as [Finding]; const [evidence, text] = cls === 'definite' && madeFor(chains, list[0]!) ? LATER : kinds[cls]; out.push({ text: `${many(list.length, 'place')} of the ${sides[worker]} Worker on the ${sides[schema]} schema: ${text}.`, evidence, basis: 'schema', refs: refs(list.map((item) => item.consumer)) }); }
  for (const worker of ['candidate', 'base'] as const) for (const itself of [false, true]) {
    const list = [...new Map(chains.needs.filter((need) => need.worker === worker && madeBy(chains, worker, 'base', [need.change]) === itself).map((need) => [`${need.symbol} ${need.ref.startByte}`, need])).values()];
    if (list.length) out.push({ text: `${many(list.length, 'statement')} of the ${sides[worker]} Worker name${list.length === 1 ? 's' : ''} a table or view that the old schema lacks and the migration makes${itself ? `. The Worker has a statement that makes it too, and whether it runs before was not followed` : ''}.`, evidence: itself ? 'possible' : 'shown', basis: 'schema', refs: refs(list) });
  }
  if (chains.unfit.length) out.push({ text: `${many(new Set(chains.unfit.map((need) => `${need.worker} ${need.symbol} ${need.ref.startByte}`)).size, 'statement')} on a table or view that the migration makes: it was not shown that the columns fit.`, evidence: 'unknown', basis: 'schema', refs: refs(chains.unfit) });
  const unread = chains.unjudged.filter((item) => item.schema === 'base' && !item.itself);
  if (unread.length) out.push({ text: `${many(unread.length, 'place')} on the old schema: the text does not say whether it needs what the migration adds.`, evidence: 'unknown', basis: 'schema', refs: refs(unread) });
  if (chains.onOld.length) out.push({ text: `${many(chains.onOld.length, 'read')} of a value that a row of the old schema does not have.`, evidence: 'possible', basis: 'schema', refs: refs(chains.onOld) });
  const guards = impact.findings.filter((item) => item.decides.length);
  for (const cls of ['definite', 'probable'] as const) { const list = guards.filter((item) => item.class === cls); if (list.length) out.push({ text: `A guard rests on ${many(list.length, 'place')} that the change meets. Whether it then refuses everybody, or lets somebody in, was not run. Test the refusal of another person, another project and a non-sponsor.`, evidence: cls === 'definite' ? 'shown' : 'possible', basis: 'guard', refs: refs(list.flatMap((item) => item.decides)) }); }
  const lost = rollback.schema.filter((one) => one.undo === 'data-is-lost');
  if (lost.length) out.push({ text: `${many(lost.length, 'change')} remove${lost.length === 1 ? 's' : ''} stored values. No rollback of the Worker brings them back.`, evidence: 'shown', basis: 'rollback', refs: refs(lost) });
  if (rollback.afterMigration.verdict !== 'fits') out.push({ text: rollback.afterMigration.text, evidence: rollback.afterMigration.evidence, basis: 'rollback', refs: [] });
  if (chains.leftOut || chains.notFollowed) out.push({ text: `${many(chains.leftOut, 'walk')} left out, and ${many(chains.notFollowed, 'statement')} whose uses were not followed to the end.`, evidence: 'unknown', basis: 'reach', refs: [] });
  for (const stage of CHANGE_STAGES) { const { partial, open } = chains.counts.stages[stage]; if (partial + open) out.push({ text: `The ${stage} stage is not settled in ${partial + open} of ${many(chains.counts.walks, 'walk')}.`, evidence: 'unknown', basis: 'reach', refs: [] }); }
  for (const gap of impact.gaps) if (gap.ref) out.push({ text: `${gap.code}: ${gap.detail}.`, evidence: 'unknown', basis: 'gap', refs: [gap.ref] });
  // Even a shown source defect speaks of the commit, and not of this statement in it.
  if (causes.length && impact.changes.length) out.push({ text: 'The release that failed also changed the schema. That they came together does not show that one caused the other.', evidence: 'possible', basis: 'incident', refs: refs(impact.changes.map((change) => ({ ref: change.definition }))) });
  // At most 30 of them are not `unknown`, so the unknown ones, which come last, always keep some room.
  const risks = [...out].sort((a, b) => WEAKER.indexOf(a.evidence) - WEAKER.indexOf(b.evidence)).slice(0, SHOWN.risks);
  return { risks, risksNotListed: out.length - risks.length };
}

export function renderChangeBrief(brief: ChangeBrief): string {
  const at = (ref: SourceRef | null | undefined): string => (ref ? ` (\`${ref.path}:${ref.startLine}\`)` : '');
  const list = (items: string[], none: string): string => (items.length ? items.map((item) => `- ${item}`).join('\n') : none);
  const part = (title: string, body: string): string => `## ${title}\n\n${body}`;
  const rest = (count: number): string[] => (count > 0 ? [`${count} more, not listed here`] : []);
  const { counts, parts, notListed } = brief.dependencies;
  return `${[
    '# Brief of a schema change', `\`${brief.repository}\` from \`${brief.base}\` to \`${brief.candidate}\`. It was read from files. A person must review it. It starts nothing.`,
    part('What changes', list(brief.changes.map((one) => `${one.detail}${at(one.ref)}`), 'The declared schema does not change, or the change could not be read.')),
    part('What it reaches', [`${Object.entries(counts).map(([kind, count]) => `${count} ${kind}`).join(', ')}. ${brief.chains.complete} of ${brief.chains.walks + brief.chains.leftOut} walks from a statement to a page and its tests are complete, and ${brief.chains.notFollowed ? 'at least ' : ''}${brief.chains.unresolved} are not.`, list(parts.map((one) => `**${one.evidence}** ${one.kind} \`${one.name}\`: ${one.why}${at(one.ref)}`), 'Nothing was found.'), ...(notListed ? [`${notListed} more are in the record.`] : [])].join('\n\n')),
    part('What stays open', list([...brief.chains.reasons.slice(0, SHOWN.reasons).map((one) => `${one.stage}: ${one.detail} (${one.walks})`), ...rest(brief.chains.reasons.length - SHOWN.reasons)], 'Nothing.')),
    part('Old and new together', ['| Worker | Schema | Result | Evidence | Why |', '| --- | --- | --- | --- | --- |', ...brief.compatibility.map((one) => `| ${one.worker} | ${one.schema} | ${one.verdict} | ${one.evidence} | ${one.because.join('; ')} |`)].join('\n')),
    part('Order of release', [`**${brief.rollout.order}** (${brief.rollout.evidence})`, ...(brief.rollout.steps.length ? [brief.rollout.steps.map((step, i) => `${i + 1}. ${step.title}.\n   - Why: ${step.because}\n   - Done when: ${step.proof}`).join('\n')] : [])].join('\n\n')),
    part('Rollback', list([`Before the migration: ${brief.rollback.beforeMigration.text}`, `After it (${brief.rollback.afterMigration.evidence}): ${brief.rollback.afterMigration.text}`, ...brief.rollback.schema.map((one) => `**${one.undo}** (${one.evidence}): ${one.text}${at(one.ref)}`)], '')),
    part('Tests', ['The full suite is always required. Run these first:', list(brief.tests.first.map((one) => `\`${one.path}\`: ${one.why.join('; ')}`), 'No test was found.'), 'To write:', list([...brief.tests.write, ...rest(brief.tests.writeNotListed)], 'None.')].join('\n\n')),
    part('Risks', list([...brief.risks.map((one) => `**${one.evidence}** ${one.text}${at(one.refs[0])}`), ...rest(brief.risksNotListed)], 'None was found by rule.')),
    ...(brief.causes.length ? [part('Causes of the incident', list(brief.causes.map((one) => `**${one.evidence}** ${one.cause}: ${one.claim}${one.for.length ? ` For: ${one.for.join(', ')}.` : ''}${one.against.length ? ` Against: ${one.against.join(', ')}.` : ''}${one.missing.length ? ` Needed: ${one.missing.join(', ')}.` : ''}${one.instead.length ? ` Others: ${one.instead.map((other) => `${other.cause} ${other.status}${other.against.length ? ` by ${other.against.join(', ')}` : ''}`).join('; ')}.` : ''}`), ''))] : []),
    part('Not known', list(brief.unknowns, 'Nothing.')),
  ].join('\n\n')}\n`;
}
