/** A synthetic class, its people and its evidence, for tests and drills. Nothing here is evidence about a real class. */
import { deriveId, digestOf, type Database, type ManualClock, type Sha256Digest } from '#shared';
import { autonomySubject, loadPolicy, type AutonomyBinding, type Policy } from '../../security/index.ts';
import { HOUR, POLICY, PROJECT, SOURCE_SHA, TASK_ID, World } from '../../security/testing.ts';
import { AutonomyEngine, contentDigest, VersionedStore, type Activation, type Approval, type AutonomyOptions, type Builder, type Checker, type Effect, type Environment, type Files, type Operation, type RollbackDrill, type TaskClass } from './index.ts';

export const ACTOR = 'agent:writer-1';
export const APPROVER = 'human:approver-1';
export const GRADER = 'agent:reviewer-1';
export const OPERATOR = 'tool:test-runner';
export const TOOL = digestOf('synthetic index builder 1');

export const taskClass = (over: Partial<TaskClass> = {}): TaskClass => ({
  schemaVersion: 'axal.autonomy-class/1', id: 'rebuild-synthetic-index', version: 1, effect: 'index.rebuild', scope: 'indexes/lab/', actorId: ACTOR, tool: { id: 'index-builder', digest: TOOL }, model: null, risk: 'low',
  maxCostMicros: 100, maxWallMs: 60_000, maxFiles: 10, maxBytes: 10_000, recoveryTargetMs: 5000, compensation: 'restore_previous', escalation: APPROVER, suiteDigest: digestOf('synthetic grading rules'), ...over,
});

/** Builds an index of the documents it is given: each word with the documents that hold it. */
export const indexOf = (documents: Record<string, string>): Files => {
  const words = new Map<string, string[]>();
  for (const [id, text] of Object.entries(documents).sort()) for (const w of new Set(text.split(' '))) words.set(w, [...(words.get(w) ?? []), id]);
  return { 'index.json': JSON.stringify([...words].sort()) };
};

/** One synthetic class for each effect. They differ in what they may ask for and where. */
export const CLASS_OF: Readonly<Record<Effect, Partial<TaskClass>>> = { 'index.rebuild': {}, 'report.refresh': { id: 'refresh-synthetic-report', effect: 'report.refresh', scope: 'reports/lab/' } };

export type HarnessOptions = { /** Which class `active` registers. */ effect?: Effect; db?: Database; clock?: ManualClock; root: string; environment?: Environment; policy?: Policy; builder?: Builder; checker?: Partial<Checker>; rehearsal?: boolean; engine?: Partial<AutonomyOptions> };
export class AutonomyHarness {
  readonly world: World;
  readonly store: VersionedStore;
  readonly engine: AutonomyEngine;
  /** What a real checker would read from the tool registry, the model pins and the sources. Tests change it. */
  readonly now = { toolDigest: TOOL, modelDigest: null as Sha256Digest | null, sourceSha: SOURCE_SHA, documents: { a: 'red blue', b: 'blue' } as Record<string, string> };
  readonly #sources = new Map<Sha256Digest, Record<string, string>>();
  readonly #class: Partial<TaskClass>;
  readonly #scope: string;
  #n = 0;

  constructor(o: HarnessOptions) {
    this.#class = CLASS_OF[o.effect ?? 'index.rebuild'];
    this.#scope = taskClass(this.#class).scope;
    const policy = o.policy ?? loadPolicy();
    // A test that passes the policy in force asks what happens today, so its engine keeps the switch.
    const rehearsal = o.rehearsal ?? (o.environment !== 'local' && (!o.policy || policy.decisions.some((d) => d.action === 'autonomy.run')));
    this.world = new World({ policy, ...(o.db ? { db: o.db } : {}), ...(o.clock ? { clock: o.clock } : {}) });
    this.store = new VersionedStore(o.root);
    const build: Builder = o.builder ?? { build: async (op) => ({ files: indexOf(this.#sources.get(op.inputs['documents']!)!), claimed: 'passed', costMicros: 10 }) };
    const checker: Checker = {
      // A shadow case names older documents, and they are still what they were.
      current: (op) => ({ toolDigest: this.now.toolDigest, modelDigest: this.now.modelDigest, sourceSha: this.now.sourceSha, inputs: op.target.startsWith(`${this.#scope}shadow`) ? op.inputs : { documents: digestOf(this.now.documents) } }),
      verify: async (op, files) => (contentDigest(files) === contentDigest(indexOf(this.#sources.get(op.inputs['documents']!)!)) ? [] : ['INDEX_WRONG']),
      ...o.checker,
    };
    this.engine = new AutonomyEngine({ db: this.world.db, clock: this.world.clock, security: this.world.engine, store: this.store, environment: o.environment ?? 'synthetic', procedures: { [o.effect ?? 'index.rebuild']: { builder: build, checker } }, recheckMs: 5, rehearsal, ...o.engine });
  }

  /** The documents that an operation names, for a builder that a test brings along. */
  documentsOf(op: Operation): Record<string, string> { return this.#sources.get(op.inputs['documents']!)!; }

  operation(classDigest: Sha256Digest, over: Partial<Operation> = {}, documents = this.now.documents): Operation {
    const digest = digestOf(documents);
    this.#sources.set(digest, structuredClone(documents));
    return { schemaVersion: 'axal.autonomy-operation/1', classDigest, project: PROJECT, taskId: TASK_ID, sourceSha: SOURCE_SHA, policyVersion: POLICY, target: `${this.#scope}main`, inputs: { documents: digest }, ...over };
  }
  /** Shadow cases that a separate reviewer grades as right, and rollback drills that worked. */
  async evidence(classDigest: Sha256Digest, cases = 50, drills = 20): Promise<void> {
    for (let i = 0; i < cases; i++) await this.case(classDigest);
    for (let i = 0; i < drills; i++) ok(this.drill(classDigest));
  }
  async case(classDigest: Sha256Digest, over: { action?: { target: string; inputs: Record<string, Sha256Digest> } | null; by?: string } = {}) {
    const op = this.operation(classDigest, { target: `${this.#scope}shadow-${++this.#n}` }, { a: `case ${this.#n}` });
    const { caseId } = ok(await this.engine.shadow(op));
    const grade = { schemaVersion: 'axal.autonomy-grade/1', project: PROJECT, caseId, suiteDigest: taskClass().suiteDigest, graderId: over.by ?? GRADER, action: over.action === undefined ? { target: op.target, inputs: op.inputs } : over.action };
    return this.engine.grade(grade, this.world.sign(over.by ?? GRADER, 'review', digestOf(grade)));
  }
  drill(classDigest: Sha256Digest, over: Partial<RollbackDrill> = {}) {
    const d: RollbackDrill = { schemaVersion: 'axal.autonomy-drill/1', project: PROJECT, classDigest, trial: `trial-${++this.#n}`, interruption: 'stop', restored: true, recoveryMs: 1, operatorId: OPERATOR, ...over };
    return this.engine.recordDrill(d, this.world.sign(d.operatorId, 'receipt', digestOf(d)));
  }
  activation(classDigest: Sha256Digest, over: Partial<Activation> = {}): Activation {
    return { schemaVersion: 'axal.autonomy-activation/1', project: PROJECT, classDigest, evidenceDigest: this.engine.readiness(classDigest).digest, maxUses: 10, notBefore: this.world.now(), expiresAt: this.world.now(24 * HOUR), ...over };
  }
  activate(activation: Activation, by = APPROVER) { return this.engine.activate(activation, this.approve(activation, by)); }
  /** A signed decision on the binding of exactly this record. `binding` changes what the person sees and signs. */
  approve(record: Activation | Operation, by = APPROVER, over: Parameters<World['decide']>[1] = {}, binding: Partial<AutonomyBinding> = {}): Approval {
    const run = 'target' in record;
    const seen: AutonomyBinding = { ...this.engine.binding(record, run ? { notBefore: this.world.now(), expiresAt: this.world.now(24 * HOUR) } : { taskId: TASK_ID, sourceSha: SOURCE_SHA }), ...binding };
    const { decision, attestation } = this.world.decide(autonomySubject(seen), { id: deriveId('dec', digestOf(seen), by, this.world.now(), ++this.#n), decisionType: run ? 'task_authorization' : 'adoption', actions: [seen.action], taskId: seen.taskId, sourceSha: seen.sourceSha, expiresAt: seen.expiresAt, ...over }, by);
    const admitted = this.world.engine.admitDecision(decision, attestation);
    if (!admitted.ok) throw new Error(`the synthetic decision was refused: ${admitted.code}`);
    return { binding: seen, decisionId: decision.id };
  }
  /** A class that is registered, proven with synthetic evidence and switched on. */
  async active(over: Partial<TaskClass> = {}): Promise<Sha256Digest> {
    const digest = this.engine.register(taskClass({ ...this.#class, ...over }));
    await this.evidence(digest);
    ok(this.activate(this.activation(digest)));
    return digest;
  }
  async go(op: Operation) { return this.engine.execute(ok(this.engine.enqueue(op, this.approve(op))).runId); }
}
export function ok<T>(r: { ok: true; value: T } | { ok: false; code: string }): T { if (!r.ok) throw new Error(r.code); return r.value; }
