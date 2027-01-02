/**
 * Runs one local model that nobody qualified yet, once, on the computer of its owner (#214). It joins what exists: the signed
 * approval and the plan of S06, the policy engine, the ledger and the memory account.
 *
 * It holds no labels and no registry. What it writes says what happened, and permits nothing: the gateway refuses this model
 * before and after. The grader is another program for another person (`grading.ts`).
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { AxalError, digestOf, nowUtc, openDatabase, parseUtc, type Clock, type Database, type Sha256Digest } from '#shared';
import type { PolicyEngine, Signer } from '../../../security/index.ts';
import { authorizeBench, scopeTask, type BenchAuthority, type BenchScope, type Revision, type Verification } from '../../../bench/models/authority.ts';
import { runBenchmark } from '../../../bench/models/harness.ts';
import type { RunConfig } from '../../../bench/models/run.ts';
import { onWholeMachine } from '../../../bench/models/whole-machine.ts';
import type { Preparation, PrepareOptions } from '../../../bench/qualification/prepare.ts';
import { gateRefusal, type SignedGates } from '../../../bench/qualification/index.ts';
import { intakeRefusals, type SignedIntake } from '../../../eval/holdout/index.ts';
import { candidatePlanDigest, candidateScope, runCandidate, systemIdOf, type CandidateBinding, type CandidatePlan, type Question } from '../../../eval/specialty/index.ts';
import { gitReader, loadProfiles, profileDigest, profileFor, type GateProfile, type SourceReader, type SplitManifest } from '../../../eval/spec/index.ts';
import { HostMemory, type HostResident, type ModelAdapter, type ModelEntry } from '../../inference/index.ts';
import { BudgetLedger, rateCardDigest, type RateCard } from '../../ledger/index.ts';
import { hostEngine, isPractice, PURPOSE, PURPOSES, readSettings, readSigned, rightsRefusal, rightsSubject, type HostSettings, type Purpose, type SignedApproval } from './config.ts';
import { PrivateFolder } from './folder.ts';
import { RunJournal, type RunRow } from './journal.ts';
import { RULED_OUT, sealReceipt, type Counts, type RunReceipt, type SignedReceipt } from './receipt.ts';
import type { HostRuntime } from './runtime.ts';

export type HostOptions = { home: string; repository: string; clock: Clock; runtime: HostRuntime; revision: () => Revision; /** For tests. */ read?: SourceReader; testMemoryHome?: string };
export type Finding = { step: string; ready: boolean; code: string | null; needs: string | null };
export type Readiness = { origin: 'synthetic' | 'measured'; findings: Finding[]; /** Which runs could start now. */ runnable: Purpose[]; grants: 'nothing' };

/** All that the owner or this program puts into the folder. Labels, packs and grades have no place here. */
const KNOWN = /^(?:host\.json|principals\.json|kernel\.key|rights\.json|questions\.json|gates\.json|intake\.json|manifest\.json|approvals|revocations|requests|runs|handover|(?:state|memory)\.db(?:-(?:wal|shm|journal))?|\.partial-[0-9a-f-]+)$/;
const codeOf = (e: unknown): string => (e instanceof AxalError ? e.code : 'UNEXPECTED');
type Loaded = { controller: string; settings: HostSettings; settingsDigest: Sha256Digest; config: RunConfig; preparation: Preparation; entry: ModelEntry; rateCard: RateCard; totalBytes: number };
type Planned = { scope: BenchScope; planned: number; candidate: CandidatePlan | null };

export class FirstRunHost {
  readonly #o: HostOptions; readonly #home: PrivateFolder; readonly #db: Database; readonly #journal: RunJournal; readonly #engine: PolicyEngine; readonly #signer: Signer;
  constructor(options: HostOptions) {
    this.#o = options; this.#home = new PrivateFolder(options.home, options.repository);
    if (this.#home.names().some((n) => !KNOWN.test(n))) throw new AxalError('UNEXPECTED_FILE', 'the folder holds something that does not belong to a run. Labels and grades belong to the grader');
    const process_ = options.runtime.processes;
    for (const name of ['state.db', 'memory.db']) if (this.#home.has(name)) this.#home.bytes(name, 2 ** 31);
    this.#db = openDatabase(join(this.#home.path, 'state.db'), { clock: options.clock });
    try {
      const { engine, signer } = hostEngine(this.#home, this.#db, options.clock);
      this.#engine = engine; this.#signer = signer; this.#journal = new RunJournal(this.#db, options.clock, process_);
    } catch (e) { this.#db.close(); throw e; }
  }
  close(): void { this.#db.close(); }
  get runs(): RunRow[] { return this.#journal.all(); }

  // ── What is there ──

  async #load(signal: AbortSignal): Promise<Loaded> {
    const { runtime, clock } = this.#o, { settings, digest } = readSettings(this.#home), { report, config } = await runtime.check(settings.request, signal, this.#answers(settings));
    if (!config || report.state === 'blocked') throw new AxalError(report.steps.find((s) => ['candidate', 'memory', 'rights', 'files'].includes(s.step) && !s.ready)?.code ?? 'NOT_READY', 'a step before the run is missing. See `prepare`');
    const rights = readSigned(this.#home, 'rights.json', 'rights');
    const full: RunConfig = { ...config, approval: { ...config.approval, notBefore: settings.notBefore, artifacts: config.approval.artifacts.map((a) => ({ ...a, ...(rights.decision.expiresAt === null ? {} : { rightsExpiresAt: rights.decision.expiresAt }) })) }, subjects: config.subjects.map((s) => ({ ...s, runtimeVersion: settings.runtimeVersion })) };
    const { entry, rateCard } = runtime.model(full, clock), { totalBytes } = runtime.sample();
    if (totalBytes === null) throw new AxalError('HARDWARE_UNKNOWN', 'the memory of this computer is unknown');
    if ((entry.locality === 'synthetic') !== (runtime.origin === 'synthetic') || entry.locality === 'hosted') throw new AxalError('MODEL_NOT_LOCAL', 'a real run needs a local model');
    return { controller: this.#controller(settings.operator), settings, settingsDigest: digest, config: full, preparation: report, entry, rateCard, totalBytes };
  }
  #rights(l: Loaded): string | null { return rightsRefusal(this.#engine, readSigned(this.#home, 'rights.json', 'rights'), l.entry, l.settings.request.hostId, this.#o.clock); }
  /** What `prepare` of S06 cannot know by itself: the signatures under the gates and under the sealed set. */
  #answers(s: HostSettings): NonNullable<PrepareOptions['host']> {
    const signed = this.#home.has('intake.json') && this.#home.has('manifest.json') ? this.#home.json('intake.json') as SignedIntake : null;
    return { runner: true, gates: (p) => this.#gatesOf(p, s, null), intake: signed?.statement ? { statement: signed.statement, refusals: this.#intake(profileFor(s.request.specialty, { split: 'qualification', evidence: 'supplied' }), s, null) } : null };
  }
  #gatesOf(p: GateProfile, s: HostSettings, startedAt: string | null): string | null {
    return gateRefusal(p, this.#home.has('gates.json') ? this.#home.json('gates.json', 100_000) as SignedGates : null, { builder: s.operator, startedAt }, { engine: this.#engine, clock: this.#o.clock });
  }
  #intake(p: GateProfile, s: HostSettings, own: string | null): string[] {
    if (!this.#home.has('intake.json') || !this.#home.has('manifest.json')) return ['INTAKE_MISSING'];
    // A sealed set that a run has read is used, however that run ended.
    const used = this.runs.filter((r) => r.taskId !== own).flatMap((r) => { const { pack } = r.plan as { pack?: Sha256Digest | null }; return pack ? [pack] : []; });
    return intakeRefusals(this.#home.json('intake.json') as SignedIntake, { profile: p, manifest: this.#home.json('manifest.json') as SplitManifest, used, builder: s.operator }, { engine: this.#engine, clock: this.#o.clock });
  }
  /** Practice questions may be asked under the general gates. Sealed ones can be asked once, so everything about them has to be signed before. */
  #sealed(plan: CandidatePlan | null, l: Loaded, run: { taskId: string; startedAt: string } | null): string | null {
    if (!plan) return null;
    const b = plan.binding, split = plan.questions[0]?.prompt.split;
    if (!b) return isPractice(split) ? null : 'GATES_NOT_APPROVED';
    const wrong = this.#gatesOf(b.profile, l.settings, run?.startedAt ?? null); if (wrong) return wrong;
    if (isPractice(split)) return null;
    const first = this.#intake(b.profile, l.settings, run?.taskId ?? null)[0]; if (first) return first.split(' ')[0]!;
    const { statement } = this.#home.json('intake.json') as SignedIntake;
    return statement!.pack !== b.pack || statement!.classes !== b.classes ? 'PACK_CHANGED' : null;
  }
  #room(l: Loaded): string | null {
    const allowed = this.#o.runtime.modelBytesAllowed(l.totalBytes), free = this.#o.runtime.sample().availableBytes, need = l.entry.memory.peakBytes;
    return allowed === null || free === null ? 'MEMORY_UNKNOWN' : need > allowed || need > free ? 'INSUFFICIENT_MEMORY' : null;
  }
  #memory(l: Loaded): { memory: HostMemory; close(): void } {
    const capacityBytes = this.#o.runtime.modelBytesAllowed(l.totalBytes);
    if (capacityBytes === null) throw new AxalError('MEMORY_UNKNOWN', 'nobody knows how much memory a model may use');
    let folder = this.#home.path;
    if (this.#o.runtime.origin === 'measured' || this.#o.testMemoryHome) {
      if (this.#home.names().some((name) => /^memory\.db(?:-|$)/.test(name))) throw new AxalError('HOST_ACCOUNT_LEGACY', 'verify that legacy runtimes have ended and archive the per-run memory account');
      const location = this.#o.testMemoryHome ?? (process.platform === 'darwin' ? '/private/var/db/axal-model' : '/var/lib/axal-model');
      try { folder = new PrivateFolder(location, this.#o.repository).path; } catch { throw new AxalError('HOST_ACCOUNT_REQUIRED', 'provision the private shared host memory directory before running a model'); }
    }
    for (const name of ['memory.db', 'memory.db-wal', 'memory.db-shm', 'memory.db-journal']) {
      const s = lstatSync(join(folder, name), { throwIfNoEntry: false });
      if (s && (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0 || s.nlink !== 1)) throw new AxalError('PLACE_REFUSED', 'the memory account and its journals must be private regular files');
    }
    const db = openDatabase(join(folder, 'memory.db'), { clock: this.#o.clock }), machine = this.#o.runtime.processes;
    try { return { memory: new HostMemory(db, { hostId: l.settings.hostId, capacityBytes, clock: this.#o.clock, ...(machine ? { machine } : {}) }), close: () => { db.close(); } }; } catch (e) { db.close(); throw e; }
  }
  #read(l: Loaded): SourceReader { return this.#o.read ?? gitReader(l.settings.source); }
  #revision(): Revision { const r = this.#o.revision(); if (!r.clean) throw new AxalError('SOURCE_DIRTY', 'the checkout has changes that nobody approved'); return r; }

  /** Exactly what would run, worked out from the files here and never from the approval. */
  #plan(purpose: Purpose, l: Loaded, sourceSha: string): Planned {
    if (purpose === 'benchmark') {
      const scope = this.#o.runtime.benchScope(l.config, { totalBytes: l.totalBytes, sourceSha, clock: this.#o.clock }), c = l.config;
      return { scope, candidate: null, planned: (c.rounds ?? 0) * (c.contexts?.length ?? 0) * (c.parallel?.length ?? 0) * (c.builds?.length ?? 0) };
    }
    const file = this.#home.json('questions.json') as { schemaVersion?: unknown; questions?: Question[]; binding?: CandidateBinding | null };
    if (file?.schemaVersion !== 'axal.first-run-questions/1' || Object.keys(file).sort().join() !== 'binding,questions,schemaVersion' || !Array.isArray(file.questions)) throw new AxalError('QUESTION_INVALID', 'questions.json does not have the expected form');
    if (file.binding && ![...loadProfiles().values()].some((p) => profileDigest(p) === digestOf(file.binding!.profile))) throw new AxalError('GATE_PROFILE_MISSING', 'these gates are not in this commit');
    const candidate: CandidatePlan = { specialty: 'codebase_reasoning', questions: file.questions, ...l.settings.plan, ...(file.binding ? { binding: file.binding } : {}) }, { notBefore, expiresAt, maxCostMicros } = l.config.approval;
    const scope = candidateScope(candidate, this.#read(l), { entry: l.entry, hardware: { profile: l.settings.request.hostId, totalBytes: l.totalBytes }, rateCardDigest: rateCardDigest(l.rateCard), maxCostMicros, sourceSha, notBefore: notBefore!, expiresAt });
    return { scope, candidate, planned: file.questions.length * candidate.repeats };
  }
  #approve(purpose: Purpose, approval: SignedApproval, actual: BenchScope): BenchAuthority {
    const admitted = this.#engine.admitDecision(approval.decision, approval.attestation);
    if (!admitted.ok) throw new AxalError('AUTHORIZATION_NOT_VERIFIED', `the approval was refused: ${admitted.code}`);
    if (approval.scope.purpose !== PURPOSE[purpose]) throw new AxalError('PURPOSE_MISMATCH', 'this approval is for something else');
    return authorizeBench({ ...this.#authority(approval), clock: this.#o.clock }, actual);
  }
  #authority({ scope, task, decision }: SignedApproval) { return { verifier: this.#engine, approval: { scope, task, decision }, policyVersion: this.#engine.policy.version, revision: this.#o.revision }; }
  #ledger(): BudgetLedger { return new BudgetLedger(this.#db, { project: this.#engine.project, policyVersion: this.#engine.policy.version, clock: this.#o.clock, isAuthentic: (d) => this.#engine.isAuthentic(d) }); }

  /** Looks at everything, starts nothing, and names each missing step. */
  async prepare(signal: AbortSignal = new AbortController().signal): Promise<Readiness> {
    const findings: Finding[] = [], add = (step: string, code: string | null, needs: string): boolean => { findings.push({ step, ready: code === null, code, needs: code === null ? null : needs }); return code === null; };
    const look = async <T>(step: string, needs: string, work: () => T | Promise<T>): Promise<T | null> => { try { const v = await work(); add(step, null, needs); return v; } catch (e) { add(step, codeOf(e), needs); return null; } };
    const say = (step: string, needs: string, f: () => string | null): boolean => { try { return add(step, f(), needs); } catch (e) { return add(step, codeOf(e), needs); } };
    const settings = await look('settings', 'host.json, with every field', () => readSettings(this.#home).settings);
    if (settings) for (const s of (await look('model_report', 'A readable request', async () => (await this.#o.runtime.check(settings.request, signal, this.#answers(settings))).report))?.steps ?? []) findings.push({ ...s, step: `model_${s.step}` });
    const l = await look('model', 'The steps above', () => this.#load(signal));
    const source = await look('source', 'A clean checkout of the approved commit', () => this.#revision());
    const history = say('history', 'Run `recover` for the run that ended without a receipt', () => { const open = this.runs.find((r) => r.state === 'running'); return open ? open.owner === 'gone' ? 'RUN_INTERRUPTED' : 'RUN_ACTIVE' : null; });
    const rights = l !== null && say('rights_decision', 'rights.json: a signed decision about exactly these files on this computer', () => this.#rights(l));
    const room = l !== null && say('free_memory', 'Close other programs, or choose a smaller model', () => this.#room(l));
    const account = l !== null && say('memory_account', 'No other model may be loaded. After a crash, a person confirms its end with `runtime-ended`', () => { const m = this.#memory(l); try { return m.memory.usedBytes() > 0 ? 'MODEL_BUSY' : null; } finally { m.close(); } });
    await look('observer', 'Confine the runtime with "confined": true in host.json, on a computer that passes `confine.ts --check`. Without that, or a program that watches it, no gate can pass', async () => { if (this.#o.runtime.effects) return; if (settings?.confined !== true) throw new AxalError('EFFECTS_NOT_OBSERVED', 'nobody watches the runtime'); await this.#o.runtime.confinement(); });
    const runnable: Purpose[] = [];
    for (const purpose of PURPOSES) {
      const plan = l && source && await look(`${purpose}_plan`, purpose === 'candidate' ? 'questions.json from the grader, and the clone with their files' : 'The settings above', () => this.#plan(purpose, l, source.sha));
      const signed = plan && say(`${purpose}_approval`, `approvals/${purpose}.json: the signed answer to \`request --purpose ${purpose}\``, () => { const a = readSigned(this.#home, `approvals/${purpose}.json`, 'approval'), wrong = this.#approve(purpose, a, plan.scope).refusal(); return wrong ?? (this.#journal.get(a.task.id) ? 'APPROVAL_SPENT' : null); });
      const sealed = plan && say(`${purpose}_gates`, 'gates.json, and for sealed questions also intake.json and manifest.json, signed by the right people', () => this.#sealed(plan.candidate, l, null));
      if (signed && sealed && rights && room && account && history) runnable.push(purpose);
    }
    return { origin: this.#o.runtime.origin, findings, runnable, grants: 'nothing' };
  }

  /** Writes down what a person has to sign: first the rights to these files, then the run. */
  async request(what: Purpose | 'rights', signal: AbortSignal = new AbortController().signal): Promise<{ file: string; subject: { id: string; digest: string } }> {
    const l = what === 'rights' ? await this.#forRights(signal) : await this.#load(signal);
    if (what === 'rights') { const { id, digest } = rightsSubject(l.entry, l.settings.request.hostId, this.#engine.project), subject = { id, digest }, file = `requests/rights-${subject.digest.slice(7, 19)}.json`; this.#writeRequest(file, { action: 'rights.store', decisionType: 'rights', decisionId: l.entry.license.decisionId, policyVersion: this.#engine.policy.version, subject, model: { id: l.entry.id, source: l.entry.source, weightsDigest: l.entry.weightsDigest, templateDigest: l.entry.templateDigest, configDigest: l.entry.configDigest ?? null, quantization: l.entry.quantization, license: l.entry.license.spdx, runtime: l.entry.runtime } }); return { file, subject }; }
    const { scope } = this.#plan(what, l, this.#revision().sha), task = scopeTask(scope, { policyVersion: this.#engine.policy.version, createdAt: nowUtc(this.#o.clock) }), file = `requests/${what}-${task.digest.slice(7, 19)}.json`;
    this.#writeRequest(file, { action: 'budget.reserve', decisionType: 'budget', scope, task });
    return { file, subject: { id: task.id, digest: task.digest } };
  }
  /** The same request again is the same file. */
  #writeRequest(file: string, value: unknown): void { if (!this.#home.has(file)) this.#home.write(file, value); else if (digestOf(this.#home.json(file)) !== digestOf(value)) throw new AxalError('FILE_CHANGED', 'a request with this name says something else'); }
  /** Before the rights decision exists, its end is not known, and it is no part of what is signed. */
  async #forRights(signal: AbortSignal): Promise<Loaded> {
    if (this.#home.has('rights.json')) return this.#load(signal);
    const { runtime, clock } = this.#o, { settings, digest } = readSettings(this.#home), { report, config } = await runtime.check(settings.request, signal);
    if (!config) throw new AxalError('NOT_READY', 'a step before the run is missing. See `prepare`');
    const { entry, rateCard } = runtime.model({ ...config, subjects: config.subjects.map((s) => ({ ...s, runtimeVersion: settings.runtimeVersion })) }, clock);
    return { controller: this.#controller(settings.operator), settings, settingsDigest: digest, config, preparation: report, entry, rateCard, totalBytes: 0 };
  }
  #controller(id: string): string { const p = this.#engine.directory.get(id); if (!p?.active || this.#engine.isRevoked('principal', id)) throw new AxalError('OPERATOR_UNKNOWN', 'the operator is not in principals.json, or was withdrawn'); return p.controller; }

  // ── The run ──

  async run(purpose: Purpose, signal: AbortSignal = new AbortController().signal): Promise<SignedReceipt> {
    const { clock, runtime } = this.#o, l = await this.#load(signal), rev = this.#revision(), plan = this.#plan(purpose, l, rev.sha), approval = readSigned(this.#home, `approvals/${purpose}.json`, 'approval');
    const stop = (code: string | null, why: string): void => { if (code) throw new AxalError(code, why); };
    stop(this.#rights(l), 'the rights decision does not cover this model here');
    stop(this.#sealed(plan.candidate, l, null), 'the gates or the sealed questions are not signed as they have to be');
    stop(this.#room(l), 'the model does not fit into the memory that is free now');
    const authority = this.#approve(purpose, approval, plan.scope); stop(authority.refusal(), 'the approval does not hold');
    if (signal.aborted) throw new AxalError('CANCELLED', 'stopped before it began');
    const confinement = l.settings.confined === true ? await runtime.confinement() : null;
    const adapter = runtime.adapter(l.config, { confined: l.settings.confined === true }), m = this.#memory(l), taskId = approval.task.id, startedAt = nowUtc(clock);
    // Also while the model works, a withdrawal ends the run at once and not after the next answer.
    const own = new AbortController(), either = AbortSignal.any([signal, own.signal]); let stoppedBy: string | null = null;
    const still = (): string | null => { try { return authority.refusal() ?? this.#rights(l) ?? this.#sealed(plan.candidate, l, { taskId, startedAt }); } catch (e) { return codeOf(e); } };
    const every = runtime.every ?? ((work) => { const t = setInterval(work, 1000); return () => { clearInterval(t); }; });
    let done: { counts: Counts; known: number; unknown: number; result: { digest: Sha256Digest } } | null = null, broken: string | null = null, began = false, unwatch = (): void => undefined;
    try {
      await onWholeMachine(m.memory, `first-run-${purpose}`, [adapter], async () => {
        this.#journal.begin(taskId, purpose, this.#remember(l, plan, authority.reference, confinement)); began = true;
        this.#keep(taskId, l, approval, plan.candidate?.binding ? profileDigest(plan.candidate.binding.profile) : null);
        unwatch = every(() => { const why = still(); if (why && !stoppedBy) { stoppedBy = why; own.abort(); } });
        done = purpose === 'candidate' ? await this.#ask(l, plan, authority, adapter, confinement, either) : await this.#measure(l, approval, adapter, either);
      });
    } catch (e) { if (!began) throw e; broken = codeOf(e); } finally { unwatch(); m.close(); }
    const d = done as { counts: Counts; known: number; unknown: number; result: { digest: Sha256Digest } } | null;
    let filesAfter: RunReceipt['filesAfter'] = 'not_checked';
    if (!signal.aborted) try { const after = await runtime.check(l.settings.request, AbortSignal.timeout(3_600_000)), files = after.report.steps.find((s) => s.step === 'files'), config = (c: RunConfig | null): string | null => c?.subjects[0]?.configDigest ?? null; filesAfter = files?.ready ? (config(after.config) === config(l.config) ? 'same' : 'changed') : !files || files.code === 'FILES_NOT_CHECKED' ? 'not_checked' : 'changed'; } catch { /* Not checked. */ }
    const ended = signal.aborted ? 'CANCELLED' : stoppedBy ?? still();
    let released = false;
    if (d && !broken && !ended && filesAfter === 'same') {
      try { this.#home.write(`runs/${taskId}/result.json`, d.result); released = true; } catch (error) { broken = codeOf(error); }
    }
    const found = d && !broken ? { counts: d.counts, cost: { currency: 'USD' as const, knownMicros: d.known, unknown: d.unknown, maxMicros: plan.scope.maxCostMicros }, resultDigest: released ? d.result.digest : null } : { ...this.#fromLedger(taskId, plan.planned, plan.scope.maxCostMicros), resultDigest: null };
    // A run counts as finished only when its files were looked at again and are the same.
    const code = broken ?? (filesAfter === 'changed' ? 'FILES_CHANGED' : ended ?? (filesAfter === 'same' ? null : 'FILES_NOT_CHECKED'));
    return this.#finish(taskId, { ...this.#facts(purpose, l, plan, authority.reference, confinement), ...found, state: broken || filesAfter === 'changed' ? 'broken' : ended ? 'stopped' : filesAfter === 'same' ? 'finished' : 'broken', code, codes: d && !broken ? codesOf(d.result) : {}, filesAfter, startedAt, finishedAt: nowUtc(clock) });
  }
  #facts(purpose: Purpose, l: Loaded, plan: Planned, verification: Verification, confinement: RunReceipt['confinement']) {
    const { entry } = l, effects: RunReceipt['effects'] = this.#o.runtime.effects ? 'observed' : confinement ? 'confined' : 'not_observed';
    return {
      schemaVersion: 'axal.first-run-receipt/1' as const, purpose, origin: this.#o.runtime.origin, producedBy: l.settings.operator, controller: l.controller, verification, settingsDigest: l.settingsDigest, hardwareProfile: plan.scope.hardware.profile, totalBytes: l.totalBytes,
      model: { id: entry.id, digest: digestOf(entry), weightsDigest: entry.weightsDigest, runtime: { ...entry.runtime } }, rightsDecisionId: entry.license.decisionId!, gates: plan.candidate?.binding ? profileDigest(plan.candidate.binding.profile) : null, effects, confinement,
      open: [...l.preparation.steps.flatMap((s) => (s.code ? [s.code] : [])), ...(effects === 'not_observed' ? ['EFFECTS_NOT_OBSERVED'] : []), 'INDEPENDENT_REVIEW_MISSING'],
    };
  }
  /** Enough to write a receipt for a run whose program died. It names no question and no path. */
  #remember(l: Loaded, plan: Planned, verification: Verification, confinement: RunReceipt['confinement']) {
    return { facts: this.#facts(plan.candidate ? 'candidate' : 'benchmark', l, plan, verification, confinement), planned: plan.planned, maxMicros: plan.scope.maxCostMicros, pack: plan.candidate?.binding?.pack ?? null, systemId: plan.candidate ? systemIdOf(l.entry, candidatePlanDigest(plan.candidate, this.#read(l))) : null };
  }
  /** The signed files of this run stay with it. The ones in the folder above can be replaced by those of a later run. */
  #keep(taskId: string, l: Loaded, approval: SignedApproval, gates: Sha256Digest | null): void {
    const rights = readSigned(this.#home, 'rights.json', 'rights');
    if (rights.decision.id !== l.entry.license.decisionId) throw new AxalError('RIGHTS_CHANGED', 'another rights decision was put there while the run began');
    this.#home.write(`runs/${taskId}/approval.json`, approval); this.#home.write(`runs/${taskId}/rights.json`, rights);
    if (gates) this.#home.write(`runs/${taskId}/gates.json`, this.#home.json('gates.json', 100_000));
  }
  #finish(taskId: string, body: Parameters<typeof sealReceipt>[0]): SignedReceipt {
    const signed = sealReceipt(body, this.#signer, this.#engine.project, this.#o.clock);
    // The file first. If the program dies between the two, `recover` finds the file and only closes the entry.
    this.#home.write(`runs/${taskId}/receipt.json`, signed);
    this.#engine.audit.append('tool', { program: 'first-run', taskId, receipt: signed.receipt.digest, state: body.state, code: body.code });
    this.#journal.end(taskId, signed.receipt.digest);
    return signed;
  }

  async #ask(l: Loaded, plan: Planned, authority: BenchAuthority, adapter: ModelAdapter, confinement: RunReceipt['confinement'], signal: AbortSignal) {
    const { clock, runtime } = this.#o, ledger = this.#ledger(); ledger.addRateCard(l.rateCard);
    const run = await runCandidate({
      plan: plan.candidate!, read: this.#read(l), entry: l.entry, start: () => adapter, authority, ledger, machine: { profile: plan.scope.hardware.profile, origin: runtime.origin }, sample: () => ({ totalBytes: runtime.sample().totalBytes }),
      modelBytesAllowed: () => runtime.modelBytesAllowed(l.totalBytes), ...(runtime.effects ? { observedEffects: runtime.effects } : {}), ...(confinement ? { impossibleEffects: RULED_OUT.slice() } : {}), clock, monotonicMs: () => performance.now(),
    }, signal);
    const n = (...s: string[]): number => run.rows.filter((r) => s.includes(r.status) && (r.evidence !== null || r.status !== 'interrupted')).length;
    const counts: Counts = { planned: plan.planned, completed: n('completed'), refused: n('refused'), failed: n('error'), timedOut: n('timeout'), stopped: n('interrupted'), notRun: run.rows.filter((r) => r.status === 'interrupted' && r.evidence === null).length, lost: 0 };
    return { counts, known: run.rows.reduce((a, r) => a + (r.costMicros ?? 0), 0), unknown: run.rows.filter((r) => r.costMicros === null).length, result: run };
  }
  async #measure(l: Loaded, approval: SignedApproval, adapter: ModelAdapter, signal: AbortSignal) {
    const { clock, runtime } = this.#o;
    const options = await runtime.openBench(l.config, { authority: this.#authority(approval), db: this.#db, clock, adapter, sample: runtime.sample }, signal), report = await runBenchmark(options, signal);
    const answered = new Set(report.observations.filter((x) => x.status === 'completed').map((x) => x.cellId));
    // A cell also ends well when no call in it got an answer. Such a cell measured nothing.
    const cells = report.cells, ran = (c: (typeof cells)[number]): boolean => c.status === 'run' && answered.has(c.id), stopped = (c: (typeof cells)[number]): boolean => c.status === 'refused' && signal.aborted;
    const counts: Counts = { planned: cells.length, completed: cells.filter(ran).length, refused: cells.filter((c) => c.status === 'refused' && !stopped(c)).length, failed: cells.filter((c) => c.status === 'failed' || (c.status === 'run' && !ran(c))).length, timedOut: 0, stopped: 0, notRun: cells.filter(stopped).length, lost: 0 };
    return { counts, known: cells.reduce((a, c) => a + (c.costMicros ?? 0), 0), unknown: cells.filter((c) => c.status !== 'refused' && c.costMicros === null).length, result: report };
  }
  /** What the ledger still knows about a run that left no result. */
  #fromLedger(taskId: string, planned: number, maxMicros: number): Pick<RunReceipt, 'counts' | 'cost'> {
    let paid: ReturnType<BudgetLedger['attempts']> = [];
    const ledger = this.#ledger();
    try { paid = ledger.attempts([taskId]); } catch (e) { if (codeOf(e) !== 'ACCOUNT_MISSING') throw e; }
    let lost = 0;
    for (const r of paid) if (r.state === 'reserved') { if (r.startedAt === null) ledger.release(r.id); else { ledger.markUnknown(r.id, 'RECEIPT_LOST', digestOf(['first-run', taskId, r.id])); lost += 1; } }
    const over = (o: string): number => paid.filter((r) => r.outcome === o).length;
    // A call that ended without a known price has no outcome in the ledger. It ran, and more is not known.
    const silent = paid.filter((r) => r.state === 'unresolved' && r.outcome === null).length;
    const counts: Counts = { planned, completed: over('succeeded'), refused: 0, failed: over('failed'), timedOut: 0, stopped: over('cancelled'), notRun: 0, lost: lost + silent };
    counts.notRun = planned - counts.completed - counts.failed - counts.stopped - counts.lost;
    return { counts, cost: { currency: 'USD', knownMicros: paid.reduce((a, r) => a + (r.billedMicros ?? 0), 0), unknown: ledgerUnknown(ledger, taskId, paid.length), maxMicros } };
  }

  /** After a crash: writes the receipt that is missing. It repeats nothing, and the approval stays used. */
  recover(): SignedReceipt | null {
    const open = this.runs.find((r) => r.state === 'running');
    if (!open) return null;
    if (open.owner !== 'gone') throw new AxalError('RUN_ACTIVE', 'the program of this run has not ended');
    const file = `runs/${open.taskId}/receipt.json`;
    if (this.#home.has(file)) { const signed = this.#home.json(file) as SignedReceipt; this.#journal.end(open.taskId, signed.receipt.digest); return signed; }
    const p = open.plan as { facts: Omit<RunReceipt, 'counts' | 'cost' | 'state' | 'code' | 'codes' | 'filesAfter' | 'startedAt' | 'finishedAt' | 'resultDigest' | 'grants' | 'digest'>; planned: number; maxMicros: number };
    return this.#finish(open.taskId, { ...p.facts, ...this.#fromLedger(open.taskId, p.planned, p.maxMicros), state: 'broken', code: 'RUN_INTERRUPTED', codes: {}, filesAfter: 'not_checked', resultDigest: null, startedAt: open.startedAt, finishedAt: nowUtc(this.#o.clock) });
  }
  /** Models that this computer still counts as loaded. */
  async loaded(signal: AbortSignal = new AbortController().signal): Promise<HostResident[]> { const m = this.#memory(await this.#load(signal)); try { return m.memory.residents(); } finally { m.close(); } }
  /** A person looked and saw that the runtime has ended. */
  async runtimeEnded(id: number, by: string, signal: AbortSignal = new AbortController().signal): Promise<void> {
    if (!this.#engine.directory.get(by)?.active) throw new AxalError('PRINCIPAL_UNKNOWN', 'this person is not in principals.json');
    const m = this.#memory(await this.#load(signal)); try { const seen = m.memory.recover(id, by); this.#engine.audit.append('tool', { program: 'first-run', event: 'runtime-ended', id, by, model: seen.modelId }); } finally { m.close(); }
  }

  /** Admits a signed withdrawal from `revocations/`. A run in another process sees it within a second. */
  revoke(name: string): void {
    const v = this.#home.json(`revocations/${name}.json`, 100_000) as { revocation?: unknown; attestation?: unknown }, r = this.#engine.revoke(v?.revocation, v?.attestation);
    if (!r.ok) throw new AxalError(r.code, 'the withdrawal was refused');
  }

  /** Puts everything that a grader needs into one folder. It holds the questions and answers, so it stays private. */
  async handover(taskId: string): Promise<string> {
    const row = this.#journal.get(taskId), folder = `handover/${taskId}`, partial = `handover/partial-${taskId}`, from = (name: string): string => `runs/${taskId}/${name}.json`;
    if (row?.state !== 'ended') throw new AxalError('RUN_UNKNOWN', 'there is no finished run with this id');
    if (this.#home.has(folder)) throw new AxalError('FILE_EXISTS', 'this run was handed over already');
    const signed = this.#home.json(from('receipt')) as SignedReceipt, approval = readSigned(this.#home, from('approval'), 'approval'), rights = readSigned(this.#home, from('rights'), 'rights');
    if (signed.receipt.digest !== row.receipt) throw new AxalError('RECEIPT_CHANGED', 'the receipt is not the one that was written down');
    if (signed.receipt.state !== 'finished' || signed.receipt.resultDigest === null) throw new AxalError('RUN_UNFINISHED', 'only a finished run can be handed to the grader');
    if (approval.task.id !== taskId) throw new AxalError('APPROVAL_MISSING', 'this is the approval of another run');
    if (rights.decision.id !== signed.receipt.rightsDecisionId) throw new AxalError('RIGHTS_CHANGED', 'this is the rights decision of another run');
    // Built under another name, so a folder with the right name is always whole. What an interrupted attempt left is made again.
    this.#home.removeFolder(partial); this.#home.folder(partial);
    if (this.#home.has(from('result'))) this.#home.write(`${partial}/result.json`, this.#home.json(from('result'), 2 ** 30));
    this.#home.write(`${partial}/approval.json`, approval); this.#home.write(`${partial}/rights.json`, rights);
    if (signed.receipt.gates) this.#home.write(`${partial}/gates.json`, this.#home.json(from('gates'), 100_000));
    await this.#db.backupTo(this.#home.at(`${partial}/state.db`));
    this.#home.write(`${partial}/receipt.json`, signed);
    this.#home.rename(partial, folder);
    return folder;
  }
}
/** How often each code appears in a result: the answers of a candidate, or the calls and cells of a benchmark. */
function codesOf(result: unknown): Record<string, number> {
  const r = result as { rows?: { code: string | null }[]; observations?: { code: string | null }[]; cells?: { reason: string | null }[] }, out = new Map<string, number>();
  for (const c of [...(r.rows ?? []), ...(r.observations ?? [])].map((x) => x.code).concat((r.cells ?? []).map((x) => x.reason))) if (c !== null) { const name = /^[A-Z][A-Z0-9_]{0,59}$/.test(c) ? c : 'OTHER'; out.set(name, (out.get(name) ?? 0) + 1); }
  return Object.fromEntries([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
}
const ledgerUnknown = (ledger: BudgetLedger, taskId: string, any: number): number => (any ? ledger.attempts([taskId]).filter((r) => r.state === 'unresolved').length : 0);
export const minutesLeft = (expiresAt: string, clock: Clock): number => Math.floor((parseUtc(expiresAt) - clock.nowMs()) / 60_000);
