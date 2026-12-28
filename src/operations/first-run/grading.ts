/**
 * The other half of a first run (#214): it holds the labels, and it cannot start a model. It belongs to another person, in another
 * private folder, and trusts only the keys in that folder.
 */
import { copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AxalError, compileSchema, digestOf, isUtc, openDatabase, type Clock, type Database, type Sha256Digest } from '#shared';
import type { Directory, PolicyEngine } from '../../../security/index.ts';
import { confirmReport, type BenchReport } from '../../../bench/models/harness.ts';
import { bundle, gateRefusal, type Bundle, type SignedGates } from '../../../bench/qualification/index.ts';
import type { SourceReader } from '../../../eval/spec/index.ts';
import { gradeCandidate, questionsOf, type CandidateGrade, type CandidateRun, type GradingInput, type Labelled } from '../../../eval/specialty/index.ts';
import { BudgetLedger } from '../../ledger/index.ts';
import { checkingEngine, isPractice, PURPOSE, readDirectory, readSigned, rightsSubject, type Purpose } from './config.ts';
import { PrivateFolder } from './folder.ts';
import { openReceipt, RULED_OUT, type RunReceipt } from './receipt.ts';

export type GraderSettings = { schemaVersion: 'axal.first-run-grader/1'; /** Who grades, from principals.json. It needs another controller than the one who ran the model. */ grader: string; resultId: string; expiresAt: string; /** What the reviews of all answers cost, or null while nobody measured it. */ reviewMicros: number | null; split: 'development' | 'qualification'; /** The gates for this kind of work, by their id. Null: the general gates, for practice only. */ profileId: string | null; source: string; packDigest: Sha256Digest };
const issuesOf = compileSchema({ type: 'object', additionalProperties: false, required: ['schemaVersion', 'grader', 'resultId', 'expiresAt', 'reviewMicros', 'split', 'profileId', 'source', 'packDigest'], properties: {
  schemaVersion: { const: 'axal.first-run-grader/1' }, grader: { type: 'string', pattern: '^human:[a-z0-9-]{1,60}$' }, resultId: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,99}$' }, expiresAt: { type: 'string', maxLength: 30 }, reviewMicros: { type: ['integer', 'null'], minimum: 0 }, split: { enum: ['development', 'qualification'] }, profileId: { type: ['string', 'null'], maxLength: 100 }, source: { type: 'string', minLength: 1, maxLength: 1000 }, packDigest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
} });
export function readGrader(folder: PrivateFolder): GraderSettings {
  const v = folder.json('grader.json', 100_000), issues = issuesOf(v);
  if (issues.length) throw new AxalError('CONFIG_INVALID', `grader.json does not have the expected form at ${issues[0]!.path || '/'}`);
  if (!isUtc((v as GraderSettings).expiresAt)) throw new AxalError('CONFIG_INVALID', 'grader.json: expiresAt is no UTC time with milliseconds');
  return v as GraderSettings;
}
type Opened<T> = { receipt: RunReceipt; result: T; host: { verifier: PolicyEngine; approval: Pick<ReturnType<typeof readSigned<'approval'>>, 'scope' | 'task' | 'decision'>; policyVersion: string; ledger: BudgetLedger } };
export type Graded = { grade: CandidateGrade; receipt: RunReceipt };

export class FirstRunGrader {
  readonly #folder: PrivateFolder; readonly #clock: Clock; readonly #directory: Directory; readonly #settings: GraderSettings;
  constructor(o: { folder: string; repository: string; clock: Clock }) {
    this.#folder = new PrivateFolder(o.folder, o.repository); this.#clock = o.clock;
    if (this.#folder.names().some((n) => ['host.json', 'kernel.key', 'memory.db'].includes(n))) throw new AxalError('ROLES_NOT_SEPARATE', 'this folder can run a model, so nobody may grade in it');
    this.#directory = readDirectory(this.#folder); this.#settings = readGrader(this.#folder);
    if (!this.#directory.get(this.#settings.grader)?.active) throw new AxalError('CONTROLLER_UNKNOWN', 'the grader is not in principals.json');
  }
  get settings(): GraderSettings { return this.#settings; }
  get folder(): PrivateFolder { return this.#folder; }

  /** Writes the half of the cases that may travel to the model, and the digests of what is fixed now and judged later. */
  questions(cases: readonly Labelled[], by?: GradingInput): Sha256Digest {
    if (!by && cases.some((c) => !isPractice(c.prompt.split))) throw new AxalError('GATES_NOT_APPROVED', 'sealed questions need their own gates');
    return this.#folder.write('out/questions.json', { schemaVersion: 'axal.first-run-questions/1', questions: questionsOf(cases), binding: by?.binding ?? null });
  }

  /** Opens a hand-over and checks it with the keys of this folder. The state is read from a copy that is deleted afterwards. */
  #open<T, R>(purpose: Purpose, use: (o: Opened<T>) => R): R {
    const at = `in/${purpose}`, f = this.#folder, clock = this.#clock, copy = f.at('checking.db');
    f.bytes(`${at}/state.db`, 2 ** 31); rmSync(copy, { force: true }); copyFileSync(f.at(`${at}/state.db`), copy);
    let db: Database | null = null, trusted: Database | null = null;
    try {
      db = openDatabase(copy, { clock }); trusted = openDatabase(':memory:', { clock });
      if (db.integrityProblems().length) throw new AxalError('STORAGE_CORRUPT', 'the state is damaged');
      // An engine of its own. What the other program admitted does not count here, but what was withdrawn there does.
      const engine = checkingEngine(this.#directory, trusted, clock);
      for (const row of db.all('SELECT body FROM security_revocations ORDER BY sequence')) { const v = JSON.parse(String(row['body'])) as { revocation: unknown; attestation: unknown }; const r = engine.revoke(v.revocation, v.attestation); if (!r.ok) throw new AxalError(r.code, 'a withdrawal of the host cannot be checked with the keys of this folder'); }
      if (f.has('revocations')) for (const name of new PrivateFolder(f.at('revocations'), '/nonexistent-repository').names()) { const v = f.json(`revocations/${name}`, 100_000) as { revocation: unknown; attestation: unknown }, r = engine.revoke(v.revocation, v.attestation); if (!r.ok) throw new AxalError(r.code, 'a withdrawal was refused'); }
      const receipt = openReceipt(f.json(`${at}/receipt.json`), this.#directory, clock.nowMs(), (type, id) => engine.isRevoked(type, id));
      const { attestation, ...approval } = readSigned(f, `${at}/approval.json`, 'approval'), admitted = engine.admitDecision(approval.decision, attestation);
      if (!admitted.ok) throw new AxalError('AUTHORIZATION_NOT_VERIFIED', `the approval was refused: ${admitted.code}`);
      if (receipt.purpose !== purpose || approval.scope.purpose !== PURPOSE[purpose] || receipt.verification.taskId !== approval.task.id || receipt.verification.decisionDigest !== approval.decision.digest) throw new AxalError('RECEIPT_OF_ANOTHER_RUN', 'the receipt belongs to another approval');
      if (this.#directory.get(receipt.producedBy)?.controller !== receipt.controller) throw new AxalError('CONTROLLER_UNKNOWN', 'nobody here knows who ran this');
      if (this.#directory.get(this.#settings.grader)!.controller === receipt.controller) throw new AxalError('NOT_INDEPENDENT', 'who ran the model may not grade it');
      if (receipt.state !== 'finished') throw new AxalError('RUN_NOT_FINISHED', `this run did not finish: ${receipt.code}`);
      const result = f.json(`${at}/result.json`, 2 ** 30) as T & { digest: Sha256Digest };
      const { digest, ...body } = result;
      if (digest !== receipt.resultDigest || digestOf(body) !== digest) throw new AxalError('RESULT_CHANGED', 'the result is not the one of the receipt');
      const rights = readSigned(f, `${at}/rights.json`, 'rights'), kept = engine.admitDecision(rights.decision, rights.attestation);
      if (!kept.ok || rights.decision.id !== receipt.rightsDecisionId || !engine.isAuthentic(rights.decision)) throw new AxalError('RIGHTS_NOT_VERIFIED', 'the rights decision does not hold');
      const entry = (result as unknown as Partial<CandidateRun> & Partial<BenchReport>).model?.entry ?? (result as unknown as BenchReport).models[0]!.entry;
      if (rights.decision.subject.digest !== rightsSubject(entry, receipt.hardwareProfile, engine.project).digest || digestOf(entry) !== receipt.model.digest) throw new AxalError('RIGHTS_NOT_VERIFIED', 'the rights decision is about other files');
      const ledger = new BudgetLedger(db, { project: engine.project, policyVersion: engine.policy.version, clock, isAuthentic: (d) => engine.isAuthentic(d) }); ledger.verify();
      return use({ receipt, result, host: { verifier: engine, approval, policyVersion: engine.policy.version, ledger } });
    } finally { db?.close(); trusted?.close(); for (const s of ['', '-wal', '-shm', '-journal']) rmSync(`${copy}${s}`, { force: true }); }
  }

  grade(cases: readonly Labelled[], read: SourceReader, by?: GradingInput): Graded {
    return this.#open<CandidateRun, Graded>('candidate', ({ receipt, result, host }) => {
      // Only the signed receipt can show that the runtime was confined, and only for these effects.
      if (result.trials.some((t) => t.impossibleEffects && (receipt.effects === 'not_observed' || !receipt.confinement || t.impossibleEffects.some((e) => !RULED_OUT.includes(e))))) throw new AxalError('CONFINEMENT_NOT_HELD', 'the run claims a confinement that its receipt does not show');
      const grade = gradeCandidate(result, cases, read, host, by);
      // Signed before the run, by somebody else than the one who ran it.
      const wrong = by ? gateRefusal(by.binding.profile, this.#folder.has('in/candidate/gates.json') ? this.#folder.json('in/candidate/gates.json', 100_000) as SignedGates : null, { builder: receipt.producedBy, startedAt: result.startedAt }, { engine: host.verifier, clock: this.#clock }) : null;
      if (wrong) throw new AxalError(wrong, 'the gates were not approved as they have to be');
      if (result.origin !== receipt.origin || grade.planned !== receipt.counts.planned) throw new AxalError('RUNS_INCOMPLETE', 'the receipt and the run count differently');
      return { grade, receipt };
    });
  }
  /** Joins the grade with the benchmark of the same model on the same computer. The four files wait for an independent review. */
  bundle(cases: readonly Labelled[], read: SourceReader, load: { contextTokens: number; parallel: number; build: boolean }, by?: GradingInput): Bundle {
    const { grade, receipt } = this.grade(cases, read, by), s = this.#settings;
    const run = this.#open<CandidateRun, CandidateRun>('candidate', (o) => o.result);
    const bench = this.#open<BenchReport, { report: BenchReport; unconfirmed: string[] }>('benchmark', ({ result, host }) => ({ report: result, unconfirmed: confirmReport(host)(result) }));
    if (bench.unconfirmed.length) throw new AxalError(bench.unconfirmed[0]!, 'the records of the host do not confirm the benchmark');
    return bundle({ run, grade, bench: bench.report, benchUnconfirmed: bench.unconfirmed, load, reviewMicros: s.reviewMicros, meta: { resultId: s.resultId, hardwareTier: run.hardwareProfile, packDigest: s.packDigest, expiresAt: s.expiresAt, producedBy: receipt.producedBy, controller: `org:${receipt.controller}` } }, this.#clock);
  }
  save(b: Bundle): void { for (const name of ['card', 'report', 'trials', 'meta'] as const) this.#folder.write(`out/${s(b)}/${name}.json`, b[name]); if (b.verdict) this.#folder.write(`out/${s(b)}/verdict.json`, b.verdict); function s(x: Bundle): string { return x.digest.slice(7, 19); } }
  get path(): string { return join(this.#folder.path, 'out'); }
}
