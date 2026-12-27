/** A synthetic product repository, a mock publisher and complete signed evidence. Nothing here opens a socket. */
import { deriveId, digestOf, linkTo, seal, testId, type Draft, type OperationReceipt, type Review } from '#shared';
import type { Attested, CapabilityGrant } from '../../../security/index.ts';
import { POLICY, PROJECT, REPOSITORY, SOURCE_SHA, TASK_ID, World, type SyntheticPrincipal } from '../../../security/testing.ts';
import { candidateTree, HandoffDesk, patchDigestOf, rulesDigestOf, type DraftPort, type HandoffBundle, type HandoffConfig, type HandoffPacket, type JudgeWanted, type PacketDraft, type ProductReader, type ProductState, type ReceiptEvidence } from './index.ts';

export const ISSUE = 4242;
export const APP = 15368;
/** The cases that this synthetic host wants. The first one is what the change repairs. */
export const WANTED: JudgeWanted = { inventory: digestOf('synthetic inventory'), cases: ['answers 404 for an unknown id', 'answers 200 for a known id'] };
export const CONFIG: HandoffConfig = { repository: REPOSITORY, branchPrefix: 'agent/axal-model/', claimHolder: 'axal-model', fallbackAppId: null, securityTests: { 'test/security.test.mjs': ['stays safe'] }, judge: () => WANTED, maxStateAgeMs: 60_000 };
/** A patch whose digest covers its files, as the sandbox makes it. */
export function patchOf(files: (Omit<HandoffPacket['patch']['files'][number], 'executable'> & { executable?: boolean })[]): HandoffPacket['patch'] {
  const content = { baseTreeDigest: digestOf('synthetic base'), files: files.map((f) => ({ ...f, executable: f.executable ?? false })) };
  return { digest: patchDigestOf(SOURCE_SHA, content), ...content };
}
export const PATCH = patchOf([{ path: 'cloudflare-worker/src/routes/example.ts', before: digestOf('old'), after: digestOf('new') }]);
const testOf = (type: 'test' | 'security') => ({ file: `test/${type === 'test' ? 'example' : 'security'}.test.mjs`, name: type === 'test' ? 'answers 404' : 'stays safe' });
/** What the sandbox signs about a run, reduced to what the handoff reads. */
export const subjectOf = (type: 'test' | 'security', patch: Pick<HandoffPacket['patch'], 'digest' | 'baseTreeDigest'> = PATCH): Record<string, unknown> => ({ sourceSha: SOURCE_SHA, baseTreeDigest: patch.baseTreeDigest, patchDigest: patch.digest, treeDigest: digestOf(['tree', patch.digest]), commandId: 'node.test', files: [testOf(type).file], expected: [testOf(type)] });
export const resultOf = (type: 'test' | 'security', outcome = 'passed'): Record<string, unknown> => ({ tests: { schemaVersion: 'axal.test-run/1', observed: [{ id: testId(testOf(type).file, testOf(type).name), outcome }] } });

/** The mock publisher. Like a careful real one, it keeps one draft for each idempotency key. */
export class MockDrafts implements DraftPort {
  readonly created: Parameters<DraftPort['createDraft']>[0][] = [];
  readonly #ids = new Map<string, string>();
  /** `lost`: the draft is created and the answer never arrives. `refused`: nothing is created. */
  failure: 'none' | 'lost' | 'refused' = 'none';
  before: () => Promise<void> | void = () => {};
  async createDraft(draft: Parameters<DraftPort['createDraft']>[0]): Promise<{ draftId: string }> {
    await this.before();
    if (this.failure === 'refused') throw new Error('synthetic refusal');
    const known = this.#ids.get(draft.idempotencyKey);
    const draftId = known ?? `mock-draft-${draft.idempotencyKey.slice(7, 19)}`;
    if (!known) { this.created.push(draft); this.#ids.set(draft.idempotencyKey, draftId); }
    if (this.failure === 'lost') throw new Error('synthetic lost answer');
    return { draftId };
  }
  async find(key: string): Promise<{ draftId: string } | null> { const draftId = this.#ids.get(key); return draftId ? { draftId } : null; }
}

export class HandoffWorld {
  readonly world: World;
  readonly drafts = new MockDrafts();
  readonly desk: HandoffDesk;
  readonly grants = new Map<string, CapabilityGrant>();
  state: ProductState;
  reads = 0;
  onRead: () => void = () => {};

  constructor(world = new World(), config: Partial<HandoffConfig> = {}) {
    this.world = world;
    const required = ['frontend (build)', 'worker (typecheck)', 'scan'];
    this.state = {
      repository: REPOSITORY, readAt: '', complete: true, main: { branch: 'main', sha: SOURCE_SHA }, issue: { number: ISSUE, state: 'open' }, claim: null, redMain: null, pulls: [],
      rules: { branch: 'main', requiredChecks: required.map((context) => ({ context, appId: APP })), requiresPullRequest: true, requiredApprovals: 0, requiresMergeQueue: true, strictUpToDate: false },
      checks: required.map((name, i) => ({ name, appId: APP, headSha: SOURCE_SHA, status: 'completed', conclusion: 'success', checkId: i + 1 })),
    };
    const reader: ProductReader = { read: async () => { this.reads += 1; const copy = structuredClone({ ...this.state, readAt: this.state.readAt || this.world.now() }); this.onRead(); return copy; } };
    this.desk = new HandoffDesk({ db: world.db, clock: world.clock, engine: world.engine, config: { ...CONFIG, ...config }, reader, drafts: this.drafts });
  }

  receipt(type: 'test' | 'security', over: Partial<Draft<'OperationReceipt'>> = {}, subject: Record<string, unknown> = subjectOf(type), by: SyntheticPrincipal = 'tool:test-runner', result: Record<string, unknown> = resultOf(type)): ReceiptEvidence {
    const now = this.world.now();
    const record: OperationReceipt = seal<'OperationReceipt'>({
      kind: 'OperationReceipt', id: deriveId('rcp', type, now), project: PROJECT, taskId: TASK_ID, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: now, actor: { type: by.split(':')[0] as 'tool', id: by, profile: null }, links: [], operation: 'sandbox.exec', idempotencyKey: `synthetic:${type}:${now}`,
      attempt: 1, status: 'succeeded', effect: 'none', startedAt: now, finishedAt: now, authorization: null, fence: 1, inputDigest: digestOf(subject), outputDigest: digestOf(result), exitCode: 0, cost: { currency: 'USD', state: 'not_applicable', reservedMicros: 0, billedMicros: null }, error: null, evidenceState: 'observed', ...over,
    });
    return { record, attestation: this.world.sign(by, 'receipt', record.digest), subject, result };
  }
  review(tested: OperationReceipt, over: Partial<Draft<'Review'>> = {}, by: SyntheticPrincipal = 'agent:reviewer-1', patchDigest = PATCH.digest): Attested<Review> {
    const now = this.world.now();
    const record = seal<'Review'>({
      kind: 'Review', id: deriveId('rev', by, now), project: PROJECT, taskId: TASK_ID, sourceSha: SOURCE_SHA, policyVersion: POLICY, createdAt: now, actor: { type: 'agent', id: by, profile: 'independent-reviewer' }, links: [],
      subject: { rel: 'subject', kind: 'Artifact', id: deriveId('art', 'patch', patchDigest), digest: patchDigest }, authorId: 'agent:writer-1', verdict: 'accepted', checks: [{ name: 'clean replay', status: 'passed', receipt: linkTo('receipt', tested) }], findings: [], limitations: ['Synthetic.'], ...over,
    });
    return { record, attestation: this.world.sign(by, 'review', record.digest) };
  }
  /** What the judge signs about the base or about the change. */
  judged(side: 'before' | 'after', draft: Pick<PacketDraft, 'base' | 'patch'> = { base: { branch: 'main', sha: SOURCE_SHA }, patch: PATCH }, tree: unknown = digestOf(['tree', draft.patch.digest]), over: Partial<Draft<'OperationReceipt'>> = {}, outcomes = side === 'before' ? ['wrong', 'passed'] : ['passed', 'passed'], change: Record<string, unknown> = {}): ReceiptEvidence {
    const sourceSha = draft.base.sha, { baseTreeDigest } = draft.patch;
    const place = side === 'before' ? { patchDigest: patchDigestOf(sourceSha, { baseTreeDigest, files: [] }), treeDigest: baseTreeDigest } : { patchDigest: draft.patch.digest, treeDigest: tree };
    const subject = { sourceSha, baseTreeDigest, ...place, commandId: 'node.judge', files: ['src/example.mjs'], expected: [], judge: { inventory: WANTED.inventory, driverDigest: digestOf('driver') }, ...change };
    const result = { tests: null, judged: { schemaVersion: 'axal.judgment/1', inventory: WANTED.inventory, outcomes: outcomes.map((outcome, i) => ({ id: WANTED.cases[i], outcome })) } };
    const failed = { status: 'failed' as const, error: { code: 'ANSWERS_WRONG', message: 'at least one answer is wrong', retryable: false } };
    return this.receipt('test', { id: deriveId('rcp', 'judge', side, this.world.now()), sourceSha, ...(side === 'before' ? failed : {}), ...over }, subject, 'tool:test-runner', result);
  }
  judgment(draft?: Pick<PacketDraft, 'base' | 'patch'>, tree?: unknown): HandoffBundle['judgment'] { return { before: this.judged('before', draft, tree), after: this.judged('after', draft, tree) }; }
  evidence(patch = PATCH): Pick<HandoffBundle, 'receipts' | 'review'> { const receipts = [this.receipt('test', {}, subjectOf('test', patch)), this.receipt('security', {}, subjectOf('security', patch))]; return { receipts, review: this.review(receipts[0]!.record, {}, undefined, patch.digest) }; }
  draft(over: Partial<PacketDraft> = {}): PacketDraft {
    return {
      taskId: TASK_ID, purpose: 'change', authorId: 'agent:writer-1', issue: ISSUE, base: { branch: 'main', sha: SOURCE_SHA }, branch: `agent/axal-model/${ISSUE}-return-404`, patch: PATCH, rulesDigest: rulesDigestOf(this.state.rules),
      title: 'Return 404 for an unknown synthetic id', summary: 'The synthetic handler answered 500 for an unknown id. It now answers 404.', limitations: ['Synthetic change.'], securityNotes: ['No new endpoint, secret or dependency.'], rollback: 'Revert this one commit. No data changes.', ...over,
    };
  }
  #grant(who: SyntheticPrincipal, capability: string, packetId: string): CapabilityGrant {
    const key = `${who} ${packetId}`;
    const grant = this.grants.get(key) ?? this.world.issue(who, { capabilities: [capability], resources: [{ type: 'artifact', id: packetId }], dataClasses: ['task_state'] }).grant;
    this.grants.set(key, grant);
    return grant;
  }
  signedFor(who: SyntheticPrincipal, capability: string, packet: Pick<HandoffPacket, 'id'>, approval: { decisionId: string; subjectId: string; subjectDigest: string } | null = null) {
    this.world.clock.advance(1);
    return this.world.signed(this.#grant(who, capability, packet.id), capability, { type: 'artifact', id: packet.id, dataClass: 'task_state' }, { approval });
  }
  approve(packet: HandoffPacket, over: Parameters<World['decide']>[1] = {}): string {
    const d = this.world.decide({ kind: 'Artifact', id: packet.id, digest: packet.digest }, { decisionType: 'publication', actions: ['handoff.publish_mock'], requestedBy: 'agent:coordinator-1', expiresAt: this.world.now(3_600_000), ...over });
    const admitted = this.world.engine.admitDecision(d.decision, d.attestation);
    if (!admitted.ok) throw new Error(`the synthetic approval was refused: ${admitted.code}`);
    return d.decision.id;
  }
  /** The bundle of `prepare`, or a failed test. */
  async prepared(draft = this.draft(), evidence: Parameters<HandoffWorld['prepare']>[1] = this.evidence()): Promise<HandoffBundle> {
    const answer = await this.prepare(draft, evidence);
    if (!answer.ok) throw new Error(`the packet was refused: ${answer.code}`);
    return answer.bundle;
  }
  /** A judgment is made up unless the test brings its own, so that the other checks can be tested one by one. */
  prepare(draft = this.draft(), given: Pick<HandoffBundle, 'receipts' | 'review'> & { judgment?: HandoffBundle['judgment'] } = this.evidence()) {
    const evidence = { ...given, judgment: 'judgment' in given ? given.judgment! : this.judgment(draft, given.receipts[0] && candidateTree(given.receipts[0].subject)) };
    return this.desk.prepare({ signed: this.signedFor('agent:coordinator-1', 'handoff.prepare', { id: deriveId('art', 'handoff', REPOSITORY, draft.issue, draft.base.sha, draft.patch.digest) }), draft, evidence });
  }
  publish(bundle: HandoffBundle, decisionId: string, subjectDigest = bundle.packet.digest) {
    return this.desk.publish({ signed: this.signedFor('system:publisher-1', 'handoff.publish_mock', bundle.packet, { decisionId, subjectId: bundle.packet.id, subjectDigest }), bundle });
  }
}
