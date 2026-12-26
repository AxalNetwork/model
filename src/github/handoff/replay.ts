import { AxalError, type Clock } from '#shared';
import { changeDigest, patchManifestOf, ReplayChallenges, type BaseCommit, type CanonicalPatch, type ChangeSet, type Isolation, type ReplayExpectation, type TrialCase } from '../../runner/index.ts';

/** What the handoff wants a signed replay to show. It never comes from the receipt itself. */
export type ReplayWanted = Omit<ReplayExpectation, 'policyVersion' | 'challenge' | 'now'>;
/** The host's memory of the replays that it asked for. Null, and any error, means that nobody here asked for this one. */
export interface ReplayPort { wanted(challenge: string, patchDigest: string, packetId: string): ReplayWanted | null }

/**
 * Asks for replays and remembers the case and the patch of each. One challenge serves one patch and one packet. It lives in
 * memory: after a restart the replay has to run again.
 */
export class ReplayBook implements ReplayPort {
  readonly #challenges: ReplayChallenges;
  readonly #wanted = new Map<string, ReplayWanted>();
  readonly #o: { isolation: readonly Isolation[]; maxAgeMs?: number };
  constructor(o: { clock: Clock; /** Must not be guessable, for example 32 random bytes. */ nonce(): string; ttlMs?: number; /** Isolations that count. `none` is only for code that a person reviewed. */ isolation: readonly Isolation[]; maxAgeMs?: number }) {
    this.#o = { isolation: [...o.isolation], ...(o.maxAgeMs === undefined ? {} : { maxAgeMs: o.maxAgeMs }) };
    this.#challenges = new ReplayChallenges({ clock: o.clock, nonce: o.nonce, ...(o.ttlMs === undefined ? {} : { ttlMs: o.ttlMs }) });
  }
  ask(c: TrialCase, base: BaseCommit, change: ChangeSet, candidateCommit: Buffer | null = null): { challenge: string; patch: CanonicalPatch } {
    // The judge's own files prove something only while the change leaves them alone.
    const mine = new Set(c.oracle.keys());
    if (change.changes.some((x) => mine.has(x.path))) throw new AxalError('PATH_NOT_ALLOWED', 'the change touches a file of the judge');
    const patch = patchManifestOf(base, change, candidateCommit);
    const challenge = this.#challenges.issue(patch.digest);
    this.#wanted.set(challenge, { ...this.#o, case: structuredClone(c), patch: { digest: patch.digest, base: patch.base, candidate: patch.candidate }, change: changeDigest(change) });
    return { challenge, patch };
  }
  wanted(challenge: string, patchDigest: string, packetId: string): ReplayWanted | null {
    const known = this.#wanted.get(challenge);
    if (!known || known.patch.digest !== patchDigest) return null;
    const refused = this.#challenges.redeem(challenge, known.patch.digest, packetId);
    if (refused === 'REPLAY_CHALLENGE_UNKNOWN') this.#wanted.delete(challenge);
    return refused ? null : known;
  }
}
/** The candidate tree of a receipt, which must be the same in all receipts of a packet. */
export const candidateTree = (subject: Record<string, unknown>): unknown => (subject['schemaVersion'] === 'axal.replay/1' ? (subject['candidate'] as { digest?: unknown } | null)?.digest : subject['treeDigest']);
export const isReplay = (subject: Record<string, unknown>): boolean => subject['schemaVersion'] === 'axal.replay/1';
