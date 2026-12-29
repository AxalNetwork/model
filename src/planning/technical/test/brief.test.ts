import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { digestOf, ManualClock, parseUtc, toUtc } from '#shared';
import { APP, DEV } from '../../../diagnosis/test/dev-plants.ts';
import { applied, recordOf, runTools } from '../../../diagnosis/test/bench.ts';
import { explainFailure, type DiagnosisRecord, type Observation } from '../../../diagnosis/index.ts';
import { manifestOf, Workbench, type Tree } from '../../../graph/test/helpers.ts';
import { IncidentEngine, observe, observeResource, type Incident, type OperationalObservation, type ResourceObservation, type ResourceSubject } from '../../../incidents/index.ts';
import { graphFacts, readConventions } from '../../spec/index.ts';
import { AS_OF, backlogOf, inputOf, openWorld, readCase, readTree } from '../../spec/replay.ts';
import { renderBrief, technicalBrief, type BriefInput, type IncidentCase, type TechnicalBrief } from '../index.ts';

const bench = new Workbench();
const world = await openWorld(readTree());
after(() => { world.close(); bench.remove(); });
// Made before the first test, because the runner cleans up as soon as no test is waiting.
const plant = DEV.find((item) => item.plant.tool === 'typecheck' && !item.plant.older)!.plant;
const HEAD = applied(plant.base, plant.change);
const [before, now] = await Promise.all([runTools(plant.base, plant.tool), runTools(HEAD, plant.tool)]);
const record = await recordOf(bench, plant.base, HEAD, now, before);
const ofCase = (name: string, more: Partial<BriefInput> = {}): TechnicalBrief => technicalBrief({ ...inputOf(world, readCase(name)), graph: world.graph, ...more });
const code = (name: string) => (error: unknown): boolean => (error as { code?: string }).code === name;

test('a feature request gives files, parts to reuse, ordered steps, tests and a way back', () => {
  const brief = ofCase('feature');
  assert.deepEqual([brief.from, brief.incident, brief.requiresHumanReview], ['request', null, true]);
  assert.deepEqual(brief.sources.filter((item) => item.role === 'write').map((item) => item.path), ['cloudflare-worker/src/routes/deals.ts']);
  // The service that already exports a deal is found by its name only, and the brief says so.
  assert.deepEqual(brief.reuse.map((item) => [item.name, item.basis]), [['requireAuth', 'here'], ['loadDeal', 'here'], ['exportDeal', 'name']]);
  assert.match(brief.reuse[2]!.why, /read it before you write something new/);
  assert.deepEqual(brief.dependencies.map((item) => `${item.kind} ${item.name}`), ['issue #30', 'package hono']);
  assert.deepEqual(brief.sequence.map((step) => step.id), brief.plan!.specification.steps.map((step) => step.id));
  assert.match(brief.sequence.find((step) => step.id === 'migration')!.undo, /leave the added schema in place/);
  assert.ok(brief.sequence.every((step) => step.undo));
  assert.ok(brief.tests.write.includes('Observes B3: A person with no part in the deal gets 404.'));
  assert.equal(brief.tests.scope, 'full-suite');
  assert.ok(brief.verification.some((item) => /in the ledger/.test(item)));
  const text = renderBrief(brief);
  for (const title of ['Source to read', 'Existing parts to build on', 'Depends on', 'Risks', 'Steps', 'Tests', 'Accepted when', 'Rollback', 'Check after release', 'Open questions']) assert.ok(text.includes(`## ${title}\n`), title);
});

test('every place in a brief is of the commit it is made at, and the same input gives the same brief', () => {
  for (const name of ['feature', 'defect', 'refactor', 'dependency-update']) {
    const brief = ofCase(name);
    for (const ref of [...brief.sources.flatMap((item) => [item.ref, ...item.symbols.map((symbol) => symbol.ref)]), ...brief.reuse.map((item) => item.ref), ...brief.dependencies.map((item) => item.ref), ...brief.risks.map((item) => item.ref), ...brief.tests.first.map((item) => item.ref)]) if (ref) assert.equal(ref.commit, brief.commit);
    assert.equal(ofCase(name, { asOf: '2026-01-02T00:30:00.000Z' }).digest, brief.digest, name);
  }
  const defect = ofCase('defect');
  assert.deepEqual(defect.tests.first.map((item) => item.path), ['cloudflare-worker/test/deals.test.ts']);
  assert.ok(defect.risks.some((item) => item.basis === 'used-elsewhere' && /^dealLabel /.test(item.text)));
});

// --- incidents -------------------------------------------------------------------
const REPOSITORY = manifestOf(HEAD).repository;
const RELEASE = manifestOf(HEAD).commit;
const START = '2026-01-01T09:00:00.000Z';
const at = (minutes: number): string => toUtc(parseUtc(START) + minutes * 60_000);
const queue: ResourceSubject = { kind: 'resource', project: 'studio', account: 'main', resource: 'mail-queue', resourceKind: 'queue', environment: 'production' };
const engine = (): IncidentEngine => new IncidentEngine({ scope: { repository: REPOSITORY, services: { web: { hosts: ['www.example.test'] } }, resources: [queue] }, clock: new ManualClock(at(10_000)) });
const step = (status: OperationalObservation['status'], from: number, to: number, more: Partial<OperationalObservation> = {}): OperationalObservation => observe({
  repository: REPOSITORY, service: 'web', environment: 'production', releaseSha: RELEASE, stage: 'build', kind: 'execution', status, work: digestOf('typecheck'), startedAt: at(from), observedAt: at(to), receivedAt: at(to), evidenceDigest: digestOf([status, from]), source: 'github-job', ...more,
} as Parameters<typeof observe>[0]);
const incident = (...seen: OperationalObservation[]): Incident => { const e = engine(); assert.deepEqual(e.ingest(seen).refused, []); return e.incidents()[0]!; };
const reading = (status: ResourceObservation['status'], from: number, value: number | null, more: Partial<ResourceObservation> = {}): ResourceObservation => { const { kind: _, ...place } = queue; return observeResource({ ...place, signal: 'queue-dead-letters', comparison: 'limit', status, value, threshold: 5, windowFrom: at(from), windowTo: at(from + 10), receivedAt: at(from + 11), staleAt: at(from + 40), ruleDigest: digestOf('rule'), evidenceDigest: digestOf([status, from]), source: 'cloudflare-metric', ...more }); };
const resource = (...seen: ResourceObservation[]): Incident => { const e = engine(); assert.deepEqual(e.ingest(seen).refused, []); return e.incidents()[0]!; };
const briefOf = async (from: IncidentCase, tree: Tree = HEAD): Promise<TechnicalBrief> => {
  const { graph } = await bench.build(tree, { cache: 'briefs' });
  const manifest = manifestOf(tree);
  const read = (path: string): string | null => tree[path] ?? null;
  return technicalBrief({ from, graph, facts: graphFacts({ graph, manifest, read }), conventions: readConventions(manifest, read), backlog: { ...backlogOf({ issues: [], pulls: [], claims: [] }), repository: manifest.repository }, asOf: AS_OF });
};
const FAILED = incident(step('failed', 0, 5));

test('a verified incident with a supported cause gives a plan to reproduce, repair, prove and release', async () => {
  const cause = record.causes.find((item) => item.status === 'supported')!;
  const brief = await briefOf({ incident: FAILED, record });
  assert.deepEqual([brief.from, brief.incident!.standing, brief.incident!.release], ['incident', 'verified', RELEASE]);
  assert.deepEqual(brief.sources.filter((item) => item.role === 'write').map((item) => item.path).sort(), [...cause.paths].sort());
  assert.equal(brief.sequence[0]!.id, 'reproduce');
  assert.ok(brief.sequence[0]!.read.length, 'the place of the symptom is where to start');
  assert.ok(brief.sequence.some((item) => item.fixes.length > 0));
  assert.ok(brief.acceptance.some((item) => /The build stage must pass for the same work/.test(item.text)));
  assert.match(brief.verification[0]!, /began after the fix was released/);
  assert.ok(brief.risks.some((item) => item.basis === 'diagnosis') && brief.risks.some((item) => /still open/.test(item.text)));
  assert.match(renderBrief(brief), /\*\*Verified\.\*\*/);
});

test('without a supported cause no file is named, and the first step is to find it', async () => {
  const bare = await briefOf({ incident: FAILED });
  assert.deepEqual(bare.sources.filter((item) => item.role === 'write'), []);
  assert.equal(bare.sequence[0]!.id, 'locate');
  assert.ok(bare.unknowns.includes('No diagnosis was given, so no file is named as the cause.'));
  const { digest: _, ...rest } = record;
  const weak = { ...rest, causes: rest.causes.map((item) => ({ ...item, status: 'possible' as const })) };
  const guess = await briefOf({ incident: FAILED, record: { ...weak, digest: digestOf(weak) } as DiagnosisRecord });
  assert.deepEqual(guess.sources.filter((item) => item.role === 'write'), []);
  assert.ok(guess.sequence.every((item) => item.fixes.length === 0), 'a possible cause gives no fix to plan');
  assert.ok(guess.unknowns.some((item) => /supports no cause/.test(item)));
});

test('with a causal answer, a file is named only when both the record and that answer support the cause', async () => {
  const seen = (id: string, fact: object, commit: string, run: number): Observation => ({ id, at: at(6), commit, run: { id: run, attempt: 1 }, ...fact }) as Observation;
  const explain = (commit: string, observations: Observation[]) => explainFailure({ failed: { repository: REPOSITORY, commit, base: 'b'.repeat(40), runId: 70, attempt: 1, failedAt: at(5) }, asOf: at(10), observations });
  const first = [seen('job', { kind: 'job', state: 'ran' }, RELEASE, 70), seen('disk', { kind: 'checkout', sha: RELEASE }, RELEASE, 70), seen('line', { kind: 'symptom', code: 'ts-error', subject: 'x' }, RELEASE, 70)];
  const more = [seen('base', { kind: 'same-check', on: 'base', result: 'passed' }, 'b'.repeat(40), 60), seen('tree', { kind: 'compared', part: 'source', result: 'changed' }, RELEASE, 70), seen('lock', { kind: 'compared', part: 'dependencies', result: 'same' }, RELEASE, 70)];
  const written = (brief: TechnicalBrief): string[] => brief.sources.filter((item) => item.role === 'write').map((item) => item.path);
  const both = await briefOf({ incident: FAILED, record, causal: explain(RELEASE, [...first, ...more]) });
  assert.ok(written(both).length > 0 && both.incident!.weighed!.some((item) => item.cause === 'source-defect' && item.evidence === 'shown'));
  const open = await briefOf({ incident: FAILED, record, causal: explain(RELEASE, first) });
  assert.deepEqual([written(open), open.sequence[0]!.id, open.incident!.causes.some((item) => item.status === 'supported')], [[], 'locate', false]);
  assert.ok(open.incident!.weighed!.every((item) => item.evidence !== 'shown') && open.sequence.every((item) => item.fixes.length === 0));
  assert.ok(open.unknowns.some((text) => /the causal answer does not, so it stays possible\. Read /.test(text)));
  assert.match(renderBrief(open), /Weighed, \*\*possible\*\*/);
  // Another cause is shown, so the file of the record is not the one to repair.
  const elsewhere = await briefOf({ incident: FAILED, record, causal: explain(RELEASE, [seen('disk', { kind: 'checkout', sha: 'c'.repeat(40) }, RELEASE, 70)]) });
  assert.deepEqual([written(elsewhere), elsewhere.incident!.weighed!.filter((item) => item.evidence === 'shown').map((item) => item.cause)], [[], ['stale-checkout']]);
  await assert.rejects(briefOf({ incident: FAILED, causal: explain('d'.repeat(40), []) }), code('BRIEF_COMMIT_MISMATCH'));
  assert.equal((await briefOf({ incident: FAILED, record })).incident!.weighed, undefined);
});

test('a signal that was lost is not an incident to repair', async () => {
  const lost = await briefOf({ incident: incident(step('unknown', 0, 5, { gap: 'access-lost', completeness: 'partial' })) });
  assert.deepEqual([lost.incident!.standing, lost.plan, lost.sequence, lost.sources], ['not-verified', null, [], []]);
  assert.match(lost.unknowns[0]!, /complete reading of the failure/);
  assert.match(renderBrief(lost), /\*\*Not verified\.\*\*/);
});

test('a later commit says what moved since the release that failed', async () => {
  const path = record.causes.find((item) => item.status === 'supported')!.because.find((item) => item.ref?.commit === RELEASE)!.ref!.path;
  const same = await briefOf({ incident: FAILED, record }, { ...HEAD, 'src/other-new.ts': 'export const other = 1;\n' });
  assert.ok(same.unknowns.some((item) => /Reproduce it here first/.test(item)));
  const moved = await briefOf({ incident: FAILED, record }, { ...HEAD, [path]: `// changed\n${HEAD[path]}` });
  assert.ok(moved.unknowns.some((item) => item.includes(`Changed since: ${path}`) && /may be gone/.test(item)));
  assert.ok(renderBrief(moved).includes(`at \`${RELEASE.slice(0, 12)}\``), 'a line of the old release is marked as such');
  assert.ok(!renderBrief(await briefOf({ incident: FAILED, record })).includes(' at `' + RELEASE.slice(0, 12)));
});

test('a synthetic Cloudflare reading gives a plan with its limit, and blames no release and no file', async () => {
  const bad = resource(reading('normal', 0, 0), reading('anomaly', 10, 9));
  const brief = await briefOf({ incident: bad });
  assert.deepEqual([brief.incident!.standing, brief.incident!.release], ['verified', null]);
  assert.ok(brief.acceptance.some((item) => /queue-dead-letters stays below its limit of 5/.test(item.text)));
  assert.match(brief.verification[0]!, /by the same rule, in a window that began after/);
  assert.equal(brief.sequence[0]!.id, 'locate');
  assert.match(brief.rollback[0]!, /Nothing says that a release caused this/);
  await assert.rejects(briefOf({ incident: bad, record }), code('BRIEF_COMMIT_MISMATCH'));
});

test('evidence of another commit, a changed record and an unclear question are refused', async () => {
  const other = incident(step('failed', 0, 5, { releaseSha: 'b'.repeat(40) }));
  await assert.rejects(briefOf({ incident: other, record }), code('BRIEF_COMMIT_MISMATCH'));
  await assert.rejects(briefOf({ incident: FAILED, record: { ...record, nextStep: 'publish it' } }), code('BRIEF_INPUT_INVALID'));
  assert.throws(() => ofCase('feature', { from: { incident: FAILED } }), code('BRIEF_INPUT_INVALID'));
  const wrong = await bench.build(APP, { cache: 'briefs' });
  assert.throws(() => ofCase('feature', { graph: wrong.graph }), code('BRIEF_COMMIT_MISMATCH'));
});

test('the module can start nothing: it has no network, no process and no writer', () => {
  const folder = new URL('../', import.meta.url);
  for (const name of readdirSync(folder).filter((file) => file.endsWith('.ts'))) assert.ok(!/node:(?:http|https|net|child_process|dgram|tls)|\bfetch\(|writeFile|appendFile|createWriteStream/.test(readFileSync(new URL(name, folder), 'utf8')), name);
});
