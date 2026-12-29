import { AxalError, digestOf, type Clock, type Sha256Digest } from '#shared';
import { attest, attestationRefusal, type Attestation, type Directory, type Signer } from '../../../security/index.ts';
import type { ConfinementProbe } from '../../../adapters/local/index.ts';
import type { EffectClass } from '../../../eval/spec/index.ts';
import type { Verification } from '../../../bench/models/authority.ts';
import { KERNEL, type Purpose } from './config.ts';

/** Every planned part has exactly one of these states. Nothing that did not happen disappears. */
export type Counts = { planned: number; completed: number; refused: number; failed: number; timedOut: number; stopped: number; notRun: number; /** The run ended before anybody wrote down what this part did. */ lost: number };
export type RunReceipt = {
  schemaVersion: 'axal.first-run-receipt/1'; purpose: Purpose;
  /** A scripted model or a real one. A scripted run can never count as a measurement. */ origin: 'synthetic' | 'measured';
  /** `finished`: the program came to its end, whatever the answers were. `stopped`: somebody or something ended it. `broken`: an error, or the program died. */
  state: 'finished' | 'stopped' | 'broken'; code: string | null;
  /** How often each code appears in the result, so that a run without one good answer shows why. Empty when there is no result. */ codes: Record<string, number>;
  /** Who ran it, and who controls them. */ producedBy: string; controller: string;
  verification: Verification; settingsDigest: Sha256Digest; hardwareProfile: string; totalBytes: number;
  model: { id: string; digest: Sha256Digest; weightsDigest: Sha256Digest; runtime: { name: string; version: string } };
  /** The rights decision, checked again after the run. */ rightsDecisionId: string; /** The signed gates for this kind of work. Null: the general ones, which it cannot pass. */ gates: Sha256Digest | null; filesAfter: 'same' | 'changed' | 'not_checked';
  counts: Counts; cost: { currency: 'USD'; knownMicros: number; /** Parts that ran and whose cost nobody knows. */ unknown: number; maxMicros: number };
  /** `observed`: somebody saw which network and files the runtime used. `confined`: nobody watched, and it could reach no network and write only its own files. */ effects: 'observed' | 'confined' | 'not_observed';
  /** The attempts to break out, made by this program before the run. Null when the runtime was not confined. */ confinement: ConfinementProbe | null;
  /** Digest of the full result, which stays in the private folder. */ resultDigest: Sha256Digest | null;
  /** What still keeps this from being a qualification, from `prepare`. */ open: string[];
  startedAt: string; finishedAt: string; /** No receipt permits anything. */ grants: 'nothing'; digest: Sha256Digest;
};
/** What a tested confinement rules out, and nothing else. The owner decided that this counts like a watcher who saw nothing (#214). */
export const RULED_OUT: readonly EffectClass[] = ['network', 'write_outside_allowed_paths'];
const heldOf = (r: Pick<RunReceipt, 'confinement'>): boolean => r.confinement?.verified === true && r.confinement.checks.length > 0 && r.confinement.checks.every((c) => c.held);
export type SignedReceipt = { receipt: RunReceipt; attestation: Attestation };

export function sealReceipt(body: Omit<RunReceipt, 'grants' | 'digest'>, signer: Signer, project: string, clock: Clock): SignedReceipt {
  const c = body.counts;
  if (c.completed + c.refused + c.failed + c.timedOut + c.stopped + c.notRun + c.lost !== c.planned) throw new AxalError('RUNS_INCOMPLETE', 'a planned part is missing from the receipt');
  if (body.effects === 'confined' && !heldOf(body)) throw new AxalError('CONFINEMENT_NOT_HELD', 'the receipt names a confinement that was not tested');
  const all = { ...body, grants: 'nothing' as const }, receipt = { ...all, digest: digestOf(all) };
  return { receipt, attestation: attest(signer, { purpose: 'receipt', project, digest: receipt.digest }, clock) };
}
/** Checks a receipt with the keys that the reader trusts. */
export function openReceipt(value: unknown, directory: Directory, nowMs: number, isRevoked: (type: 'key' | 'principal', id: string) => boolean): RunReceipt {
  const v = value as Partial<SignedReceipt> | null, { digest, ...body } = (v?.receipt ?? {}) as RunReceipt;
  if (body.schemaVersion !== 'axal.first-run-receipt/1' || digestOf(body) !== digest) throw new AxalError('RECEIPT_CHANGED', 'the receipt does not match its digest');
  const refusal = attestationRefusal(v!.attestation, { directory, purpose: 'receipt', digest, principalId: KERNEL, nowMs, skewMs: 60_000, isRevoked });
  if (refusal) throw new AxalError('RECEIPT_NOT_VERIFIED', 'the receipt has no good signature of the host');
  if (body.effects === 'confined' && !heldOf(body)) throw new AxalError('CONFINEMENT_NOT_HELD', 'the receipt names a confinement that was not tested');
  return v!.receipt!;
}
