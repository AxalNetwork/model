import { compileSchema, nowUtc, type Clock } from '#shared';
import { IntakeError, byText, digestOf } from './canonical.ts';
import { withdrawnIn, type PairTrust } from './pair-review.ts';
import { withdrawnRightsIn } from './rights-approval.ts';

/** One review that is out of force for good. Each entry carries the digest of the one before it. */
export type WithdrawnReview = { seq: number; review: string; at: string; prev: string; digest: string };
export type WithdrawnFile = { schemaVersion: 'intake-withdrawn-reviews/1'; entries: WithdrawnReview[] };
export type WithdrawnHead = { seq: number; digest: string };

const sha = { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' }, fields = { seq: { type: 'integer', minimum: 1 }, review: sha, at: { type: 'string', minLength: 1 }, prev: { type: 'string' }, digest: sha };
const shape = compileSchema({
  type: 'object', additionalProperties: false, required: ['schemaVersion', 'entries'],
  properties: { schemaVersion: { const: 'intake-withdrawn-reviews/1' }, entries: { type: 'array', items: { type: 'object', additionalProperties: false, required: Object.keys(fields), properties: fields } } },
});

export const withdrawnHead = (entries: readonly WithdrawnReview[]): WithdrawnHead => ({ seq: entries.length, digest: entries.at(-1)?.digest ?? 'genesis' });

/**
 * Reads the record of withdrawn reviews. `value` is null if there is no such file. `seen` is a head that an earlier run printed and that the
 * host keeps apart from the file, as `<seq>:<digest>`. With it, a record that was deleted, cut short or put back from an old copy is refused.
 */
export function openWithdrawn(value: unknown, seen = ''): WithdrawnReview[] {
  const at = /^(\d{1,9}):(genesis|sha256:[0-9a-f]{64})$/.exec(seen);
  if (seen && !at) throw new IntakeError('the last known withdrawal is not written as number:digest');
  if (value !== null && shape(value).length) throw new IntakeError('the record of withdrawn reviews is malformed');
  const entries = value === null ? [] : (value as WithdrawnFile).entries;
  let prev = 'genesis';
  entries.forEach(({ digest, ...body }, i) => {
    if (body.seq !== i + 1 || body.prev !== prev || digestOf(body) !== digest) throw new IntakeError(`the record of withdrawn reviews is broken at entry ${i + 1}`);
    prev = digest;
  });
  if (at && withdrawnHead(entries.slice(0, Number(at[1]))).digest !== at[2]) throw new IntakeError('the record of withdrawn reviews is older than one already seen, or belongs to another history');
  return entries;
}

/** Adds what these reviews and the list of reviewers withdraw. Nothing ever leaves the record. Returns the same array if nothing is new. */
export function keepWithdrawn(entries: WithdrawnReview[], signed: readonly unknown[], trust: PairTrust, clock: Clock, approvals: readonly unknown[] = []): WithdrawnReview[] {
  const known = new Set(entries.map((e) => e.review));
  const fresh = [...new Set([...(trust.withdrawn ?? []), ...withdrawnIn(signed, trust), ...withdrawnRightsIn(approvals, trust)])].filter((d) => !known.has(d)).sort(byText);
  if (!fresh.length) return entries;
  const out = [...entries], at = nowUtc(clock);
  for (const review of fresh) {
    const body = { seq: out.length + 1, review, at, prev: withdrawnHead(out).digest };
    out.push({ ...body, digest: digestOf(body) });
  }
  return out;
}
