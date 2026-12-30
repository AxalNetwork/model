import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestOf, ManualClock, sha256 } from '#shared';
import { INTAKE_ROLES, type IntakeStatement } from '../../../eval/holdout/index.ts';
import { loadGates, profileFor } from '../../../eval/spec/index.ts';
import { gradeCandidate } from '../../../eval/specialty/candidate.ts';
import { SPECIALTIES, SPECIALTY_RULES } from '../../../src/inference/index.ts';
import { loadTiers } from '../../hardware/plan.ts';
import { loadCatalogue, type Artifact, type Catalogue } from '../../models/catalogue.ts';
import { parseConfig } from '../../models/run.ts';
import { compatibility, loadSpecs, specRows, zeroUpperPpm, type SpecFile } from '../index.ts';
import { checkFiles, parseRequest, prepareMeasurement, renderSpecs, SPECS_PAGE, type PrepareOptions, type PrepareRequest, type Preparation } from '../prepare.ts';

const file = (): SpecFile => JSON.parse(readFileSync(new URL('../specs.json', import.meta.url), 'utf8')) as SpecFile;
const changed = (change: (f: SpecFile) => void): SpecFile => { const f = file(); change(f); return f; };
const spec = (id: string) => loadSpecs().find((s) => s.id === id)!;
const invalid = { code: 'SPECS_INVALID' };

test('every kind of work has one comparable specification', () => {
  const rows = loadSpecs();
  assert.deepEqual(rows.map((r) => r.id), [...SPECIALTIES]);
  assert.equal(new Set(rows.map((r) => r.digest)).size, 15);
  for (const r of rows) assert.deepEqual([r.taskClass, r.capability, r.profile], Object.values(SPECIALTY_RULES[r.id]));
  const s = spec('security_review');
  assert.deepEqual([s.passCases, s.criticalUpperPpm, s.longestCallMs], [54, 48_703, 10_000 + 66_667]);
  // Known values: 1 - 0.05^(1/n).
  assert.deepEqual([zeroUpperPpm(1), zeroUpperPpm(50)], [950_000, 58_156]);
  assert.throws(() => zeroUpperPpm(0), invalid);
});

test('a specification that contradicts the gateway or hides a gap is refused', () => {
  const f = file(), at = (id: string) => f.specs.findIndex((s) => s.id === id), patch = at('d1_sql'), gap = at('engineering_planning'), off = at('venture_workflow'), json = at('security_review');
  const wrong: [string, (x: SpecFile) => void][] = [
    ['a missing row', (x) => { x.specs.pop(); }], ['another order', (x) => { x.specs.reverse(); }], ['a status that nobody gave', (x) => { (x as { status: string }).status = 'approved'; }],
    ['prose instead of a patch', (x) => { x.specs[patch]!.answer = 'json'; }], ['a grader that does not exist', (x) => { x.specs[json]!.form = 'eval/specialty/none.ts'; }],
    ['a hidden missing form', (x) => { x.specs[gap]!.open = []; }], ['a form that is there and called missing', (x) => { x.specs[json]!.open = ['ANSWER_FORM_MISSING']; }],
    ['a hidden disabled route', (x) => { x.specs[off]!.open = []; }], ['a route that is on and called disabled', (x) => { x.specs[json]!.open = ['ROUTE_DISABLED']; }],
    ['no room for the question', (x) => { x.specs[json]!.maxOutputTokens = 8193; }], ['families of four cases', (x) => { x.specs[json]!.families = 13; }],
    ['a handful of cases', (x) => { x.specs[json]!.sealedCases = 29; }], ['no critical mistake', (x) => { x.specs[json]!.critical = []; }],
  ];
  for (const [name, change] of wrong) assert.throws(() => specRows(changed(change)), invalid, name);
  // At the limits it is allowed, so the refusals above are about the limits.
  specRows(changed((x) => { x.specs[json]!.maxOutputTokens = 8192; x.specs[json]!.families = 12; }));
  const [one, two] = [specRows(file())[json]!, specRows(changed((x) => { x.revision = 2; }))[json]!];
  assert.notEqual(one.digest, two.digest);
});

test('the first work has a form and a grader, and its gates are open as long as they ask for what it cannot show', () => {
  const s = spec('codebase_reasoning'), gates = loadGates(), sealed = JSON.parse(readFileSync(new URL('../../../eval/spec/manifests/qualification.json', import.meta.url), 'utf8')) as { cases: { grader: string }[] };
  const answers = sealed.cases.filter((c) => c.grader === 'answer_with_citations').length;
  assert.equal(s.form, 'eval/specialty/candidate.ts'); assert.equal(typeof gradeCandidate, 'function');
  assert.equal(s.open.includes('TOO_FEW_SEALED_CASES'), answers < s.sealedCases, `${answers} sealed questions`);
  assert.ok(gates.gates.some((g) => g.metric === 'completeRuns' && g.minimum > answers), 'the general gates still cannot be passed, so the work has a profile of its own');
  assert.deepEqual([s.open.includes('GATES_NOT_APPROVED'), profileFor('codebase_reasoning', { split: 'qualification', evidence: 'supplied' }).cases.minimum], [true, s.sealedCases]);
});

test('compatibility is calculated per kind of work, and nothing may run without rights', () => {
  const c = loadCatalogue(), t = loadTiers();
  const rows = compatibility(spec('typescript_react'), c, t);
  assert.ok(rows.length > 0 && rows.every((r) => r.stops.includes('RIGHTS_DECISION_MISSING')));
  const of = (artifactId: string, hostId: string) => rows.find((r) => r.artifactId === artifactId && r.hostId === hostId);
  assert.equal(of('qwen3.5-9b.mlx-4bit', 'm5-pro-64'), undefined, 'this model was not proposed for code');
  assert.equal(of('qwen3-coder-30b-a3b.mlx-4bit', 'linux-test-32'), undefined, 'this machine runs no models');
  assert.deepEqual(of('qwen3-coder-30b-a3b.mlx-4bit', 'existing-mac')!.stops, ['RIGHTS_DECISION_MISSING', 'MEMORY_UNKNOWN']);
  assert.deepEqual(of('qwen3-coder-30b-a3b.mlx-4bit', 'm5-pro-64')!.stops, ['RIGHTS_DECISION_MISSING']);
  // 32 GB of dense weights leave 307 GB/s only about nine tokens a second.
  assert.deepEqual([of('qwen2.5-coder-32b.mlx-8bit', 'm5-pro-64')!.speedPossible, of('qwen2.5-coder-32b.mlx-8bit', 'm5-pro-64')!.stops.includes('TOO_SLOW')], [false, true]);
  assert.equal(of('qwen3-coder-30b-a3b.mlx-4bit', 'large-128')!.speedPossible, null, 'an unknown bandwidth is not a yes');
  assert.ok(of('qwen4-35b-a3b.mlx-4bit', 'm5-pro-64')!.stops.includes('MODEL_UNAVAILABLE'));
  const long = { ...spec('typescript_react'), contextTokens: 32_769 };
  assert.ok(compatibility(long, c, t).find((r) => r.modelId === 'qwen2.5-coder-32b')!.stops.includes('CONTEXT_EXCEEDED'));
});

test('the page is the generated one', () => { assert.equal(readFileSync(SPECS_PAGE, 'utf8'), renderSpecs()); });

// Small invented files stand for weights. No model is involved anywhere.
const dir = mkdtempSync(join(tmpdir(), 'axal-prepare-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const folder = join(dir, 'mlx'), gguf = join(dir, 'model.gguf'), socketPath = join(dir, 'server.sock'), bytes = 'invented weights';
mkdirSync(folder); writeFileSync(join(folder, 'model.safetensors'), bytes); writeFileSync(join(folder, 'chat_template.jinja'), 'template'); writeFileSync(gguf, bytes);
const pinned = (id: string, name: string): Artifact => ({
  ...loadCatalogue().artifacts.find((a) => a.id === id)!, files: [{ name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }], templateDigest: sha256('template'),
});
const MLX = 'qwen3-coder-30b-a3b.mlx-4bit', GGUF = 'qwen3-coder-30b-a3b.gguf-q4_k_m';
const real = loadCatalogue(), catalogue: Catalogue = { ...real, artifacts: real.artifacts.map((a) => (a.id === MLX ? pinned(MLX, 'model.safetensors') : a.id === GGUF ? pinned(GGUF, 'model.gguf') : a)) };
const clock = new ManualClock('2026-12-27T00:00:00.000Z');
const request = (over: Partial<PrepareRequest> = {}): PrepareRequest => ({
  specialty: 'security_review', artifactId: MLX, hostId: 'm5-pro-64', seed: 'first', local: { runtime: 'mlx-lm', modelDirectory: folder },
  approval: { approver: 'human:owner', rightsDecisionId: 'dec_synthetic1', expiresAt: '2026-12-28T00:00:00.000Z', maxCostMicros: 1000 }, sealed: { pack: digestOf('pack'), protocol: digestOf('protocol') }, ...over,
});
/** What a host program would say when people had signed everything. The numbers are invented, and no such set exists. */
const intake = { pack: digestOf('pack'), roles: Object.fromEntries(INTAKE_ROLES.map((r) => [r, r])), counts: { cases: 200, facts: 1000, families: 20, largestFamily: 10, otherGrader: 0, groups: Object.fromEntries(['critical', 'adversarial', 'abstain', 'answerable', 'area:architecture', 'area:agent_mcp', 'area:cross_module', 'area:debugging'].map((g) => [g, 50])) } } as unknown as IntakeStatement;
const host: NonNullable<PrepareOptions['host']> = { gates: () => null, intake: { statement: intake, refusals: [] }, runner: true };
const run = (over: Partial<PrepareRequest> = {}) => prepareMeasurement(request(over), { catalogue, clock, host });
const codes = (p: Preparation): string[] => p.steps.filter((s) => !s.ready).map((s) => `${s.step}:${s.code}`);

test('with everything there, it writes settings that the benchmark accepts, and still permits nothing', async () => {
  for (const [artifactId, local] of [[MLX, request().local], [GGUF, { runtime: 'llama.cpp', weightFile: gguf, socketPath }]] as const) {
    const { report, config } = await run({ artifactId, local });
    assert.deepEqual([codes(report), report.state, report.grants], [[], 'ready', 'nothing']);
    const c = parseConfig(JSON.parse(JSON.stringify(config)));
    assert.deepEqual([c.subjects[0]!.artifactId, c.rounds, c.contexts, c.approval.maxCostMicros, c.callTimeoutMs], [artifactId, 3, [8192, 16_384], 1000, 153_334]);
    // The report can be shown to others, so it repeats no path.
    assert.ok(!JSON.stringify(report).includes(dir));
    assert.ok(JSON.stringify(config).includes(dir));
  }
});

test('each missing step is named, and the settings exist only when speed and memory may be measured', async () => {
  const cases: [Partial<PrepareRequest>, string[], Preparation['state']][] = [
    [{ sealed: null }, ['sealed_set:SEALED_SET_MISSING'], 'benchmark_only'],
    [{ sealed: { pack: digestOf('another'), protocol: digestOf('protocol') } }, ['sealed_set:PACK_CHANGED'], 'benchmark_only'],
    [{ specialty: 'venture_workflow' }, ['grader:GRADER_MISSING', 'route:ROUTE_DISABLED'], 'benchmark_only'],
    [{ specialty: 'venture_research' }, ['grader:CRITICAL_EVIDENCE_UNSUPPORTED', 'route:ROUTE_DISABLED'], 'benchmark_only'],
    [{ approval: null }, ['rights:RIGHTS_MISSING', 'files:FILES_NOT_CHECKED'], 'blocked'],
    [{ approval: { ...request().approval!, expiresAt: '2026-12-27T00:00:00.000Z' } }, ['rights:RIGHTS_EXPIRED', 'files:FILES_NOT_CHECKED'], 'blocked'],
    [{ local: null }, ['files:FILES_MISSING'], 'blocked'],
    [{ local: { runtime: 'mlx-lm', modelDirectory: join(dir, 'none') } }, ['files:FILES_MISSING'], 'blocked'],
    [{ local: { runtime: 'llama.cpp', weightFile: gguf, socketPath } }, ['files:RUNTIME_MISMATCH'], 'blocked'],
    [{ local: { runtime: 'ollama', name: 'coder:30b' } }, ['files:OLLAMA_MANIFEST_NOT_PINNED'], 'blocked'],
    [{ hostId: 'existing-mac' }, ['memory:MEMORY_UNKNOWN'], 'blocked'],
    [{ hostId: 'no-such-host' }, ['candidate:NOT_FOR_THIS_WORK', 'memory:MEMORY_UNKNOWN'], 'blocked'],
    [{ artifactId: 'somebodys-model' }, ['candidate:NOT_PINNED', 'memory:MEMORY_UNKNOWN', 'files:NOT_PINNED'], 'blocked'],
    [{ specialty: 'engineering_planning' }, ['form:ANSWER_FORM_MISSING', 'grader:GRADER_MISSING'], 'benchmark_only'],
    [{ specialty: 'bug_diagnosis' }, ['candidate:NOT_FOR_THIS_WORK', 'memory:MEMORY_UNKNOWN'], 'blocked'],
  ];
  for (const [over, expected, state] of cases) {
    const { report, config } = await run(over);
    assert.deepEqual([codes(report), report.state, config === null], [expected, state, state === 'blocked'], JSON.stringify(Object.keys(over)));
    assert.ok(report.steps.every((s) => s.ready === (s.needs === null)));
  }
  const slow = await prepareMeasurement(request({ artifactId: 'qwen2.5-coder-32b.mlx-8bit' }), { catalogue, clock, files: () => Promise.reject(new Error('gone')) });
  assert.ok(codes(slow.report).includes('speed:TOO_SLOW'));
});

test('without a host program the four steps that need one stay open, and it says how many cases are missing', async () => {
  const at = async (h?: Partial<typeof host>) => (await prepareMeasurement(request({ specialty: 'codebase_reasoning' }), { catalogue, clock, ...(h ? { host: { ...host, ...h } } : {}) })).report;
  assert.deepEqual([codes(await at({})), (await at({})).state], [[], 'ready']);
  const alone = await at();
  assert.deepEqual([codes(alone), alone.state, alone.gates.profile], [['gates:GATES_NOT_APPROVED', 'sealed_set:INTAKE_NOT_CHECKED', 'cases:TOO_FEW_CASES', 'runner:RUNNER_MISSING'], 'benchmark_only', 'codebase_reasoning.qualification.supplied']);
  assert.deepEqual(alone.gates.missingCases.find((x) => x.subject === 'cases'), { code: 'TOO_FEW_CASES', subject: 'cases', have: 0, need: 60 });
  assert.deepEqual(alone.gates.missingCases.map((x) => x.subject), ['cases', 'families', 'facts', 'critical', 'adversarial', 'abstain', 'answerable', 'area:architecture', 'area:agent_mcp', 'area:cross_module', 'area:debugging']);
  assert.deepEqual(codes(await at({ gates: () => 'GATES_APPROVED_TOO_LATE', runner: false, intake: { statement: intake, refusals: ['NOT_SIGNED author'] } })), ['gates:GATES_APPROVED_TOO_LATE', 'sealed_set:INTAKE_REFUSED', 'runner:RUNNER_MISSING']);
  // Enough cases in total, and too few of one kind.
  const few = { ...intake, counts: { ...intake.counts, groups: { ...intake.counts.groups, critical: 9 } } };
  assert.deepEqual((await at({ intake: { statement: few, refusals: [] } })).gates.missingCases, [{ code: 'GROUP_TOO_SMALL', subject: 'critical', have: 9, need: 10 }]);
});

test('files that are not the pinned ones are refused, and without a decision they are not opened', async () => {
  const good = await checkFiles(request().local!, new AbortController().signal);
  const state = async (found: typeof good) => codes((await prepareMeasurement(request(), { catalogue, clock, host, files: () => Promise.resolve(found) })).report);
  assert.deepEqual(await state(good), []);
  assert.deepEqual(await state({ ...good, weights: digestOf('other') }), ['files:FILES_DIFFER']);
  assert.deepEqual(await state({ ...good, weights: null }), ['files:FILES_DIFFER']);
  assert.deepEqual(await state({ ...good, template: digestOf('other') }), ['files:TEMPLATE_DIFFERS']);
  // Nobody pinned the other files, so they do not stop a run. They go into what is signed.
  const subject = async (config: typeof good['config']) => (await prepareMeasurement(request(), { catalogue, clock, host, files: () => Promise.resolve({ ...good, config: config! }) })).config!.subjects[0]!;
  assert.deepEqual([(await subject(digestOf('tokenizer'))).configDigest, (await subject(null)).configDigest], [digestOf('tokenizer'), undefined]);
  let opened = 0;
  await prepareMeasurement(request({ approval: null }), { catalogue, clock, files: () => { opened++; return Promise.resolve(good); } });
  assert.equal(opened, 0);
});

test('a request with more fields, a detour or a false time is refused without repeating it', () => {
  for (const bad of [{ ...request(), qualified: true }, request({ local: { runtime: 'mlx-lm', modelDirectory: '/a/../secret' } }), request({ local: { runtime: 'llama.cpp', weightFile: '/a//secret', socketPath } }), request({ approval: { ...request().approval!, expiresAt: 'secret' } }), request({ specialty: 'secret' as never }), request({ approval: { ...request().approval!, approver: 'agent:secret' } })])
    assert.throws(() => parseRequest(bad), (e: Error & { code?: string }) => e.code === 'REQUEST_INVALID' && !e.message.includes('secret'));
});

test('the command lists the work, and writes no settings for a blocked measurement', () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../prepare.ts', import.meta.url)), ...args], { encoding: 'utf8' });
  const wanted = join(dir, 'request.json');
  writeFileSync(wanted, JSON.stringify(request({ approval: null })));
  const [list, blocked, none] = [cli('--list'), cli('--request', wanted, '--out', join(dir, 'run.json')), cli()];
  assert.deepEqual([list.status, list.stdout.trim().split('\n').length], [0, 15]);
  assert.deepEqual([blocked.status, blocked.stderr.trim()], [1, 'NOT_READY: there are no settings while a step before the run is missing']);
  assert.equal((JSON.parse(blocked.stdout) as Preparation).state, 'blocked');
  assert.equal(none.status, 1);
});
