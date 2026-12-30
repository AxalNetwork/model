/**
 * A first run with a scripted model, test keys and two folders that are deleted afterwards (#214). Nothing here is a measurement.
 *   npm run first-run:rehearse        from the settings to the four files for a reviewer
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AxalError, deriveId, digestOf, type Decision } from '#shared';
import { directoryDocument, HOUR, POLICY, START, syntheticKey, World } from '../../security/testing.ts';
import { authorizeBench, scopeModels, type BenchScope, type Revision } from '../../bench/models/authority.ts';
import { digestOfArtifact, loadCatalogue } from '../../bench/models/catalogue.ts';
import { planOf } from '../../bench/models/run.ts';
import { benchPlanDigest } from '../../bench/models/scope.ts';
import { ANSWERS } from '../../bench/models/synthetic.ts';
import { prepareMeasurement } from '../../bench/qualification/prepare.ts';
import { candidate, CARD, FILES, PACK, SHA, THREE } from '../../eval/specialty/test/candidate.support.ts';
import { readTree } from '../../eval/spec/calibration/cases.ts';
import { corpus, freshDevelopment, readPin } from '../../eval/spec/test/corpus.ts';
import { perfectTrial } from '../../eval/spec/verify-pack.ts';
import { loadGates, profileDigest, profileFor, type SourceReader } from '../../eval/spec/index.ts';
import { inspectPack, INTAKE_ROLES } from '../../eval/holdout/index.ts';
import type { GateApproval } from '../../bench/qualification/index.ts';
import type { GradingInput, Labelled } from '../../eval/specialty/index.ts';
import { BudgetLedger, rateCardDigest } from '../../src/ledger/index.ts';
import { SyntheticModel, type ChatRequest, type ModelEntry, type SyntheticReply } from '../../src/inference/index.ts';
import { FirstRunHost, type HostOptions } from '../../src/operations/first-run/host.ts';
import { FirstRunGrader } from '../../src/operations/first-run/grading.ts';
import type { HostRuntime } from '../../src/operations/first-run/runtime.ts';
import type { ConfinementProbe } from '../../adapters/local/index.ts';
import type { Purpose, SignedApproval } from '../../src/operations/first-run/config.ts';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const ARTIFACT = 'gpt-oss-20b.mlx-mxfp4-q8', TIER = 'm5-pro-64', RIGHTS_ID = deriveId('dec', 'first-run-rights');
const GiB = 1024 ** 3;

export class FirstRunWorld {
  readonly w = new World(); readonly top: string; readonly home: string; readonly graderHome: string; readonly models: string;
  readonly state = { sha: SHA, clean: true, files: 'same' as 'same' | 'changed', /** The tokenizer and the settings next to the weights. */ config: digestOf('configuration'), availableBytes: 40 * GiB as number | null, totalBytes: 64 * GiB as number | null, started: 0, /** What the attempts to break out found. */ probe: { platform: 'synthetic', checks: [{ name: 'not: reaches a server', held: true }], verified: true } as ConfinementProbe, onChat: (_n: number, _r: ChatRequest): void => {}, tick: [] as (() => void)[] };
  readonly seen: ChatRequest[] = []; replies: readonly SyntheticReply[]; settings: Record<string, unknown>; pack: readonly Labelled[] = PACK; by: GradingInput | undefined; #n = 0; entry: ModelEntry | null = null;

  constructor(replies: readonly SyntheticReply[] = THREE) {
    this.replies = replies; this.top = realpathSync(mkdtempSync(join(tmpdir(), 'axal-first-run-')));
    [this.home, this.graderHome, this.models] = ['host', 'grader', 'models'].map((n) => { const p = join(this.top, n); mkdirSync(p, { mode: 0o700 }); return p; }) as [string, string, string];
    mkdirSync(join(this.models, 'x')); mkdirSync(join(this.top, 'source'));
    this.settings = {
      schemaVersion: 'axal.first-run-host/1', hostId: 'synthetic-computer', operator: 'agent:writer-1', runtimeVersion: '1', notBefore: this.w.now(), modelFolders: [this.models], source: join(this.top, 'source'),
      request: { specialty: 'codebase_reasoning', artifactId: ARTIFACT, hostId: TIER, seed: 'rehearsal', local: { runtime: 'mlx-lm', modelDirectory: join(this.models, 'x') }, approval: { approver: 'human:approver-1', rightsDecisionId: RIGHTS_ID, expiresAt: this.w.now(48 * HOUR), maxCostMicros: 500_000_000 }, sealed: null },
      plan: { repeats: 1, limits: { maxOutputTokens: 300, callTimeoutMs: 2000, loadTimeoutMs: 2000, seed: 1, maxEvidenceBytes: 50_000 } },
    };
    this.put('host', 'host.json', this.settings); this.put('host', 'principals.json', directoryDocument()); this.put('grader', 'principals.json', directoryDocument());
    writeFileSync(join(this.home, 'kernel.key'), syntheticKey('policy:kernel').export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    this.put('grader', 'grader.json', { schemaVersion: 'axal.first-run-grader/1', grader: 'human:observer-1', resultId: 'rehearsal-1', expiresAt: this.w.now(20 * 24 * HOUR), reviewMicros: 30, split: 'development', profileId: null, source: join(this.top, 'source'), packDigest: digestOf('synthetic pack') });
  }
  end(): void { rmSync(this.top, { recursive: true, force: true }); }
  put(who: 'host' | 'grader', name: string, value: unknown): void { const p = join(who === 'host' ? this.home : this.graderHome, name); mkdirSync(dirname(p), { recursive: true, mode: 0o700 }); writeFileSync(p, `${JSON.stringify(value)}\n`, { mode: 0o600 }); }

  read: SourceReader = readTree;
  /** Invented cases that are enough for the sealed gates, and a script that knows every answer. Signs the gates and the intake. */
  seal(size = 60): void {
    const profile = profileFor('codebase_reasoning', { split: 'qualification', evidence: 'supplied' }), made = corpus(profile, size), { w } = this;
    this.pack = made.pack.cases.map((c): Labelled => ({ prompt: c.prompt, gold: c.gold, files: FILES })); this.read = readPin;
    this.replies = this.pack.map((c) => { const s = perfectTrial(c.prompt, c.gold).submission!; return JSON.stringify({ abstained: s.abstained, reason: s.abstentionReason, facts: s.facts.map((f) => ({ key: f.key, value: f.value, citations: f.citations.map(({ path, startLine, endLine }) => ({ path, startLine, endLine })) })) }); });
    this.by = { binding: { profile, pack: made.manifest.packCommitment, selection: digestOf('selection'), classes: digestOf(made.classes) }, classes: made.classes, sealed: { manifest: made.manifest, pack: made.pack } };
    this.settings = { ...this.settings, plan: { ...(this.settings['plan'] as object), repeats: 3 }, request: { ...(this.settings['request'] as object), sealed: { pack: made.manifest.packCommitment, protocol: digestOf('protocol') } } }; this.put('host', 'host.json', this.settings);
    this.put('grader', 'grader.json', { ...JSON.parse(readText(join(this.graderHome, 'grader.json'))) as object, split: 'qualification', profileId: profile.id });
    this.signGates();
    const roles = { author: 'system:publisher-1', custodian: 'tool:test-runner', reviewer: 'agent:reviewer-1' } as const, seen = inspectPack({ project: 'studioos-engineering', profile, manifest: made.manifest, pack: made.pack, classes: made.classes, roles, known: [], used: [], ...freshDevelopment(), read: readPin, readable: [], clock: w.clock });
    if (!seen.statement) throw new Error(JSON.stringify(seen));
    this.put('host', 'manifest.json', made.manifest);
    this.put('host', 'intake.json', { statement: seen.statement, attestations: Object.fromEntries(INTAKE_ROLES.map((r) => [r, w.sign(roles[r], 'review', digestOf(seen.statement))])) });
  }
  signGates(over: Partial<GateApproval> = {}, by = 'human:approver-1'): void {
    const approval: GateApproval = { schemaVersion: 'axal.gate-approval/1', approvalId: 'dec_gates0001', project: 'studioos-engineering', profile: profileDigest(this.by!.binding.profile), base: digestOf(loadGates()), by, at: this.w.now(), expiresAt: this.w.now(48 * HOUR), ...over };
    this.put('host', 'gates.json', { approval, attestation: this.w.sign(by, 'decision', digestOf(approval)) });
  }

  readonly runtime: HostRuntime = {
    origin: 'synthetic',
    check: (request, _signal, host) => { const a = loadCatalogue().artifacts.find((x) => x.id === ARTIFACT)!; return prepareMeasurement(request, { clock: this.w.clock, ...(host ? { host } : {}), files: async () => ({ weights: this.state.files === 'same' ? digestOfArtifact(a) : digestOf('other'), template: a.templateDigest, config: this.state.config }) }); },
    model: (c) => { const a = c.approval.artifacts[0]!, entry: ModelEntry = { ...candidate, ...(c.subjects[0]!.configDigest ? { configDigest: c.subjects[0]!.configDigest } : {}), runtime: { name: 'synthetic', version: c.subjects[0]!.runtimeVersion! }, license: { ...candidate.license, decisionId: a.rightsDecisionId, expiresAt: a.rightsExpiresAt ?? null } }; this.entry = entry; return { entry, rateCard: CARD(START, c.approval.expiresAt) }; },
    // Benchmark cases have a name with a slash. Everything else is a question of the pack.
    adapter: () => new SyntheticModel(this.entry!, (r) => { this.state.started += 1; this.seen.push(r); this.state.onChat(this.seen.length, r); return r.requestId.includes('/') ? JSON.stringify(ANSWERS[r.requestId.split('/').at(-1)!]) : this.replies[this.#n++ % this.replies.length]!; }),
    sample: () => ({ totalBytes: this.state.totalBytes, availableBytes: this.state.availableBytes, swapUsedBytes: 0, milliwatts: 60_000 }), modelBytesAllowed: () => 30 * GiB,
    benchScope: (c, at): BenchScope => ({ schemaVersion: 'axal.bench-scope/1', purpose: 'hardware_benchmark', repository: 'AxalNetwork/model', sourceSha: at.sourceSha, hardware: { profile: c.profile, totalBytes: at.totalBytes }, planDigest: benchPlanDigest(planOf(c)), buildDigest: null, rateCardDigest: rateCardDigest(this.runtime.model(c, at.clock).rateCard), models: scopeModels([this.entry!]), maxCostMicros: c.approval.maxCostMicros, notBefore: c.approval.notBefore!, expiresAt: c.approval.expiresAt }),
    openBench: async (c, o) => {
      const authority = authorizeBench({ ...o.authority, clock: o.clock }, this.runtime.benchScope(c, { totalBytes: this.state.totalBytes!, sourceSha: this.state.sha, clock: o.clock })), ledger = new BudgetLedger(o.db, { project: 'studioos-engineering', policyVersion: POLICY, clock: o.clock, isAuthentic: (d) => o.authority.verifier.isAuthentic(d) });
      ledger.addRateCard(this.runtime.model(c, o.clock).rateCard); let ms = 0;
      return { plan: planOf(c), subjects: [{ entry: this.entry!, adapter: o.adapter }], machine: { profile: c.profile, origin: 'synthetic' }, authorization: 'synthetic', authority, modelBytesAllowed: () => 30 * GiB, mayRun: () => true, ledger, taskId: authority.open(ledger), sample: o.sample, clock: o.clock, monotonicMs: () => (ms += 7) };
    },
    effects: () => [], confinement: () => Promise.resolve(this.state.probe), every: (work) => { this.state.tick.push(work); return () => { this.state.tick = this.state.tick.filter((x) => x !== work); }; },
  };
  readonly revision = (): Revision => ({ sha: this.state.sha, clean: this.state.clean });
  host(over: Partial<HostOptions> = {}): FirstRunHost { return new FirstRunHost({ home: this.home, repository: ROOT, clock: this.w.clock, runtime: this.runtime, revision: this.revision, read: this.read, ...over }); }
  async with<T>(use: (h: FirstRunHost) => Promise<T> | T, over: Partial<HostOptions> = {}): Promise<T> { const h = this.host(over); try { return await use(h); } finally { h.close(); } }
  grader(): FirstRunGrader { return new FirstRunGrader({ folder: this.graderHome, repository: ROOT, clock: this.w.clock }); }

  /** What the owner does outside this repository: read the request, and sign it. */
  async signRights(over: Partial<Decision> = {}, by?: string): Promise<void> {
    const { subject } = await this.with((h) => h.request('rights'));
    this.put('host', 'rights.json', this.w.decide({ kind: 'Artifact', ...subject }, { id: RIGHTS_ID, decisionType: 'rights', actions: ['rights.store'], requestedBy: 'agent:benchmark', expiresAt: this.w.now(47 * HOUR), ...over } as never, by));
  }
  async sign(purpose: Purpose, over: Partial<Decision> = {}, by?: string): Promise<SignedApproval> {
    const { file } = await this.with((h) => h.request(purpose)), { scope, task } = JSON.parse(readText(join(this.home, file))) as Pick<SignedApproval, 'scope' | 'task'>;
    const approval = { scope, task, ...this.w.decide({ kind: 'Task', id: task.id, digest: task.digest }, { decisionType: 'budget', taskId: task.id, sourceSha: scope.sourceSha, actions: ['budget.reserve'], requestedBy: 'agent:benchmark', expiresAt: scope.expiresAt, ...over } as never, by) };
    this.put('host', `approvals/${purpose}.json`, approval);
    return approval;
  }
  /** The grader gives the questions without the answers, and the owner signs the rights and one run. */
  async ready(purpose: Purpose = 'candidate'): Promise<SignedApproval> { this.giveQuestions(); await this.signRights(); return this.sign(purpose); }
  giveQuestions(): void { this.grader().questions(this.pack, this.by); copy(join(this.graderHome, 'out/questions.json'), join(this.home, 'questions.json')); }
  async handOver(taskId: string, purpose: Purpose): Promise<void> { const from = join(this.home, await this.with((h) => h.handover(taskId))); mkdirSync(join(this.graderHome, 'in', purpose), { recursive: true, mode: 0o700 }); for (const n of ['result.json', 'receipt.json', 'approval.json', 'rights.json', 'gates.json', 'state.db'].filter((x) => existsSync(join(from, x)))) copy(join(from, n), join(this.graderHome, 'in', purpose, n)); }
}
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
const readText = (p: string): string => readFileSync(p, 'utf8');
export const copy = (from: string, to: string): void => { copyFileSync(from, to); };
/** Starts a run in another program and kills that program while the model works. `f` holds the same keys and clock. The caller removes both folders. */
export async function killedRun(before: (at: Killed) => Promise<void> = async () => {}): Promise<{ f: FirstRunWorld; at: Killed }> {
  const child = spawn(process.execPath, ['--no-warnings', 'test/integration/first-run-crash.ts'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  const at = await new Promise<Killed>((done, fail) => { child.stdout.once('data', (b: Buffer) => { done(JSON.parse(b.toString('utf8')) as Killed); }); child.once('exit', () => { fail(new Error('it ended too early')); }); });
  try { await before(at); } finally { const dead = new Promise((r) => { child.once('exit', r); }); child.kill('SIGKILL'); await dead; }
  return { f: new FirstRunWorld(), at };
}
export type Killed = { top: string; home: string; taskId: string };
export const LOAD = { contextTokens: 8192, parallel: 1, build: false };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const f = new FirstRunWorld();
  try {
    console.log('SYNTHETIC. A script plays the model, and the keys are for tests. This is no measurement.\n');
    const show = (title: string, x: unknown): void => { console.log(`${title}: ${JSON.stringify(x)}`); };
    show('Missing at the start', (await f.with((h) => h.prepare())).findings.filter((x) => !x.ready).map((x) => `${x.step} ${x.code}`));
    await f.ready('benchmark'); const bench = await f.with((h) => h.run('benchmark')); show('Benchmark', { state: bench.receipt.state, counts: bench.receipt.counts });
    const a = await f.sign('candidate'); show('Can run now', (await f.with((h) => h.prepare())).runnable);
    const { receipt } = await f.with((h) => h.run('candidate')); show('Candidate', { state: receipt.state, origin: receipt.origin, counts: receipt.counts, cost: receipt.cost, open: receipt.open, grants: receipt.grants });
    await f.handOver(bench.receipt.verification.taskId, 'benchmark'); await f.handOver(a.task.id, 'candidate');
    const g = f.grader(), { grade } = g.grade(f.pack, readTree); show('Grade', { right: grade.report.metrics['passRate']!.numerator, of: grade.planned, gates: grade.report.gates.filter((x) => x.result !== 'pass').map((x) => `${x.metric} ${x.result}`), unconfirmed: grade.unconfirmed });
    const b = g.bundle(f.pack, readTree, LOAD); g.save(b); show('For the reviewer', { origin: b.result.origin, gatesPassed: b.result.gatesPassed, costPerAcceptedMicros: b.result.costPerAcceptedMicros });
  } catch (e) { console.error(e instanceof AxalError ? `${e.code}: ${e.message}` : e); process.exitCode = 1; } finally { f.end(); }
}
