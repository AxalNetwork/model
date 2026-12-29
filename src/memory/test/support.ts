import { deriveId, digestOf, linkTo, ManualClock, openDatabase, type ContractRecord, type Decision, type Review } from '#shared';
import { actor, decision, POLICY, PROJECT, receipt, review, SOURCE_SHA, sourceRef, T0, T1 } from '#test-support/records';
import { appendRevocation, type LedgerEntry } from '../../intake/index.ts';
import { ADMIT, ExperienceStore, HoldoutGuard, holdoutFile, lessonSubject, RESOLVE, sealLesson, type CodeState, type Lesson, type LessonDraft, type Trust } from '../index.ts';

/** Invented records. No lesson here describes a real change. */
export const FIX = 'a'.repeat(40), OTHER = 'b'.repeat(40), REPO = 'AxalNetwork/StudioOS', FILE = 'cloudflare-worker/src/relay.ts', KEY = 'src_relay';
export const NOW = '2026-12-24T15:00:00.000Z', LATER = '2027-03-01T00:00:00.000Z';
export const SEALED = 'The nightly export drops its final row whenever the page size divides the total evenly.';
export const guard = () => new HoldoutGuard(holdoutFile([{ id: 'case-1', keys: ['c'.repeat(40)], texts: [SEALED] }], 'synthetic-salt'));
export const trust = (over: Partial<Trust> = {}): Trust => ({ project: PROJECT, policyVersion: POLICY, isAuthentic: () => true, mayUse: () => true, independent: () => true, ...over });
export const throwsCode = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

export type Spec = Partial<LessonDraft> & { tag?: string; verdict?: Review['verdict']; run?: 'succeeded' | 'failed'; key?: string; writer?: string };
export function lesson(spec: Spec = {}): { lesson: Lesson; records: ContractRecord[] } {
  const { tag = 'one', verdict = 'accepted', run = 'succeeded', key = KEY, writer = 'agent:writer-1', ...over } = spec;
  const source = sourceRef({ id: deriveId('src', tag), path: FILE, contentDigest: digestOf(tag) });
  const test = receipt({ id: deriveId('rcp', tag), status: run, inputDigest: digestOf(['input', tag]), idempotencyKey: `fixture:${tag}:0001`, ...(run === 'failed' ? { exitCode: 1, error: { code: 'TEST_FAILED', message: 'One test failed.', retryable: false } } : {}) });
  const outcome = review({ id: deriveId('rev', 'outcome', tag), verdict, authorId: writer, checks: [{ name: 'relay test', status: verdict === 'accepted' ? 'passed' as const : 'failed' as const, receipt: linkTo('receipt', test) }] });
  const records = [source, test, outcome];
  return {
    records,
    lesson: sealLesson({
      project: PROJECT, kind: 'accepted_fix', topic: 'relay/retry-limit', title: 'Relay retries need a ceiling', guidance: 'Stop after five deliveries and record the last error.', rootCause: 'The retry loop had no upper bound.',
      scope: { repository: REPO, paths: [FILE], symbols: [{ path: FILE, name: 'deliver', digest: digestOf('deliver v2') }] }, base: SOURCE_SHA, change: FIX,
      evidence: [linkTo('supports', source), linkTo('receipt', test), linkTo('supports', outcome)], sourceKeys: [{ source: source.id, key, file: digestOf(['file', tag]) }],
      failedAttempts: [], tests: [{ name: 'relay test', receipt: test.id }], outcomeReview: outcome.id, confidence: 'medium',
      applicability: { dependencies: [{ name: 'hono', version: '4.1.0' }], decisions: [{ id: 'adr-7', digest: digestOf('adr-7') }], bounds: '' },
      restrictions: ['internal engineering only'], supersedes: [], author: 'agent:diagnoser-1', createdAt: T1, expiresAt: LATER, ...over,
    }),
  };
}
export const rejected = (over: Spec = {}) => lesson({ tag: 'rejected', kind: 'rejected_patch', verdict: 'rejected', run: 'failed', topic: 'relay/unbounded-retry', change: OTHER, guidance: 'Do not retry inside the request.', rootCause: null, applicability: { dependencies: [], decisions: [], bounds: 'Only while deliver runs inside the request.' }, ...over });

export const reviewOf = (l: Lesson, over: Partial<Review> = {}): Review => review({ id: deriveId('rev', 'lesson', l.id), subject: lessonSubject(l), authorId: l.author, ...over } as never);
export const decisionOn = (subject: { id: string; digest: string }, action = ADMIT, over: Partial<Decision> = {}): Decision =>
  decision({ id: deriveId('dec', subject.id, action, over), decisionType: 'memory_admission', subject: { rel: 'subject', kind: 'Artifact', id: subject.id, digest: subject.digest }, requestedBy: 'agent:diagnoser-1', actions: [action], createdAt: '2026-12-24T14:00:00.000Z', expiresAt: LATER, actor: actor('human', 'approver-1'), ...over } as never);

/** A person's choice of `winner` over every lesson in `losers`. */
export const choose = (winner: Lesson, losers: Lesson[], over: Partial<Decision> = {}): Decision => decisionOn(winner, RESOLVE, { links: losers.map((l) => ({ rel: 'supersedes', kind: 'Artifact', id: l.id, digest: l.digest })), ...over });
export const code = (over: Partial<CodeState> = {}): CodeState => ({ repository: REPO, commit: SOURCE_SHA, symbolDigest: () => digestOf('deliver v2'), dependency: () => '4.1.0', decision: () => digestOf('adr-7'), ...over });
export const withdraw = (key = KEY, ledger: LedgerEntry[] = []) => appendRevocation(ledger, { sourceKey: key, uses: 'all', reason: 'withdrawn', actor: 'owner', at: T0 });
export function store(over: { trust?: Trust; guard?: HoldoutGuard | null; path?: string } = {}) {
  const clock = new ManualClock(NOW), db = openDatabase(over.path ?? ':memory:', { clock });
  return { clock, db, s: new ExperienceStore(db, { clock, trust: over.trust ?? trust(), guard: over.guard === undefined ? guard() : over.guard }) };
}
export function admit(s: ExperienceStore, x: { lesson: Lesson; records: ContractRecord[] }, ledger: LedgerEntry[] = []) {
  s.stage(x.lesson, x.records, ledger);
  return s.admit(x.lesson.id, reviewOf(x.lesson), decisionOn(x.lesson), ledger);
}
export const find = (s: Pick<ExperienceStore, 'lookup'>, over: Partial<CodeState> = {}, ledger: LedgerEntry[] = [], paths = [FILE]) => s.lookup({ paths, code: code(over), ledger: () => ledger }).map((f) => f.id);
