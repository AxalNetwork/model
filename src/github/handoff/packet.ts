import { deriveId, digestOf, nowUtc, parseUtc, scanValue, toUtc, validateRecord, type Clock } from '#shared';
import { bodyDigest, isSafePath, withDigest, type PolicyEngine } from '../../../security/index.ts';
import { packetIssues, refuse, type HandoffBundle, type HandoffConfig, type HandoffPacket, type ReceiptEvidence } from './contract.ts';
import { isMigration } from './live.ts';

const DAY = 86_400_000;
/**
 * Files that a change from this system may never touch. Workflows and agent rules decide who may do
 * what in the product, and the change log has its own owner there.
 */
const CLOSED_PATHS = /^(?:\.github\/|\.git(?:modules|attributes)?(?:\/|$)|\.claude\/|CHANGELOG\.md$)|(?:^|\/)(?:AGENTS|CLAUDE)\.md$|(?:^|\/)CODEOWNERS$/i;

export type PacketDraft = Pick<HandoffPacket, 'taskId' | 'purpose' | 'authorId' | 'issue' | 'base' | 'branch' | 'patch' | 'rulesDigest' | 'title' | 'summary' | 'limitations' | 'securityNotes' | 'rollback'> & { ttlMs?: number };

/** One change for one issue on one base always has the same id, whoever prepares it and whenever. */
export const packetIdOf = (p: { repository: string; issue: number; base: { sha: string }; patch: { digest: string } }): string => deriveId('art', 'handoff', p.repository, p.issue, p.base.sha, p.patch.digest);

/** Puts the evidence together. It grants nothing: `verifyBundle` decides whether the packet holds. */
export function buildPacket(draft: PacketDraft, evidence: Pick<HandoffBundle, 'receipts' | 'review'>, context: { engine: PolicyEngine; config: HandoffConfig; clock: Clock }): HandoffBundle {
  const { ttlMs = DAY / 2, ...body } = draft;
  const { engine, config, clock } = context;
  const { record: review } = evidence.review;
  const packet = withDigest({
    schemaVersion: '1.0.0', kind: 'HandoffPacket', id: packetIdOf({ repository: config.repository, ...draft }), project: engine.project, repository: config.repository, sourceSha: draft.base.sha, policyVersion: engine.policy.version, createdAt: nowUtc(clock), expiresAt: toUtc(clock.nowMs() + ttlMs), ...body,
    receipts: evidence.receipts.map((e) => ({ type: e.type, name: e.name, id: e.record.id, digest: e.record.digest })), review: { id: review.id, digest: review.digest, reviewerId: review.actor.id },
  } as Omit<HandoffPacket, 'digest'>);
  return { packet, receipts: evidence.receipts, review: evidence.review };
}

/** Checks the packet and every record it refers to, now. An earlier success is never remembered. */
export function verifyBundle(bundle: HandoffBundle, context: { engine: PolicyEngine; config: HandoffConfig; clock: Clock }): void {
  const { packet: p } = bundle;
  const { engine, config, clock } = context;
  const now = nowUtc(clock);
  try { if (packetIssues(p).length) refuse('PACKET_INVALID', 'the packet does not match its schema'); } catch { refuse('PACKET_INVALID', 'the packet does not match its schema'); }
  if (p.digest !== bodyDigest(p) || p.id !== packetIdOf(p)) refuse('PACKET_CHANGED', 'the packet does not match its digest');
  if (p.project !== engine.project || p.repository !== config.repository) refuse('REPOSITORY_NOT_ALLOWED', 'the packet is for another project or repository');
  if (p.policyVersion !== engine.policy.version) refuse('POLICY_CHANGED', 'the packet was made under another policy');
  if (now >= p.expiresAt || parseUtc(p.expiresAt) - parseUtc(p.createdAt) > DAY || parseUtc(p.createdAt) > clock.nowMs() + 5000) refuse('PACKET_EXPIRED', 'the packet is too old');
  if (p.sourceSha !== p.base.sha) refuse('PACKET_CHANGED', 'the evidence and the base name different commits');
  const suffix = p.branch.startsWith(config.branchPrefix) ? p.branch.slice(config.branchPrefix.length) : '';
  if (!new RegExp(`^${p.issue}-[a-z0-9]+(?:-[a-z0-9]+)*$`).test(suffix) || p.branch === p.base.branch) refuse('BRANCH_NOT_ALLOWED', 'the branch does not follow the product convention');
  for (const f of p.patch.files) {
    if (!isSafePath(f.path) || f.path.endsWith('/') || CLOSED_PATHS.test(f.path)) refuse('PATH_NOT_ALLOWED', 'the change touches a file that is closed to this system');
    if (isMigration(f.path) && f.before !== null) refuse('PATH_NOT_ALLOWED', 'an existing migration can never change');
    if (f.before === f.after) refuse('PACKET_INVALID', 'a listed file has no change');
  }
  if (new Set(p.patch.files.map((f) => f.path.toLowerCase())).size !== p.patch.files.length) refuse('PACKET_INVALID', 'a file is listed twice');
  if (scanValue(p).length) refuse('PACKET_UNSAFE', 'the packet contains what looks like a secret or a private link');
  if (!['test', 'security'].every((type) => p.receipts.some((r) => r.type === type)) || bundle.receipts.length !== p.receipts.length) refuse('RECEIPT_MISSING', 'test and security evidence are both needed');
  p.receipts.forEach((listed, i) => {
    const e = bundle.receipts[i];
    if (!e || e.type !== listed.type || e.name !== listed.name || e.record.id !== listed.id || e.record.digest !== listed.digest) return refuse('RECEIPT_MISSING', 'a listed receipt was not supplied');
    checkReceipt(e, p, context);
  });
  checkReview(bundle, context);
}

function checkReceipt(e: ReceiptEvidence, p: HandoffPacket, { engine, clock }: { engine: PolicyEngine; clock: Clock }): void {
  const r = e.record;
  if (!validateRecord(r, { kind: 'OperationReceipt', project: p.project }).ok) refuse('RECEIPT_FORGED', 'a receipt is not a valid record');
  // Only a runner's own key counts. The author of a change cannot vouch for its tests.
  const runner = engine.directory.get(r.actor.id);
  if (r.actor.type !== 'tool' || !runner?.active || !runner.roles.includes('test') || r.actor.id === p.authorId || engine.signatureRefusal(e.attestation, { purpose: 'receipt', digest: r.digest, principalId: r.actor.id })) refuse('RECEIPT_FORGED', 'a receipt was not signed by a trusted runner');
  if (digestOf(e.subject) !== r.inputDigest || (e.subject['patchDigest'] ?? e.subject['change']) !== p.patch.digest || r.taskId !== p.taskId || r.sourceSha !== p.sourceSha) refuse('RECEIPT_OTHER_CHANGE', 'a receipt is about another change');
  if (r.status !== 'succeeded' || r.exitCode !== 0 || r.evidenceState !== 'observed') refuse('RECEIPT_NOT_PASSED', 'a required run did not pass');
  if (r.policyVersion !== p.policyVersion || clock.nowMs() - parseUtc(r.createdAt) > DAY || parseUtc(r.createdAt) > clock.nowMs() + 5000) refuse('RECEIPT_STALE', 'a receipt is too old');
}

function checkReview({ packet: p, review }: HandoffBundle, { engine, clock }: { engine: PolicyEngine; clock: Clock }): void {
  const r = review.record;
  if (!validateRecord(r, { kind: 'Review', project: p.project }).ok || r.id !== p.review.id || r.digest !== p.review.digest || r.actor.id !== p.review.reviewerId || engine.signatureRefusal(review.attestation, { purpose: 'review', digest: r.digest, principalId: r.actor.id })) refuse('REVIEW_FORGED', 'the review was not signed by the reviewer it names');
  const [author, reviewer] = [engine.directory.get(p.authorId), engine.directory.get(r.actor.id)];
  if (r.authorId !== p.authorId || !author || !reviewer?.active || !reviewer.roles.includes('review') || reviewer.roles.includes('write') || reviewer.id === author.id || reviewer.controller === author.controller) refuse('REVIEW_NOT_INDEPENDENT', 'the reviewer and the author answer to the same controller');
  if (r.verdict !== 'accepted') refuse('REVIEW_NOT_ACCEPTED', 'the review did not accept the change');
  if (r.subject.kind !== 'Artifact' || r.subject.digest !== p.patch.digest || r.sourceSha !== p.sourceSha || r.taskId !== p.taskId) refuse('REVIEW_OTHER_CHANGE', 'the review is about another change');
  if (r.policyVersion !== p.policyVersion || clock.nowMs() - parseUtc(r.createdAt) > DAY || parseUtc(r.createdAt) > clock.nowMs() + 5000) refuse('REVIEW_STALE', 'the review is too old');
}

/** The pull request text, in the headings of the product's own template. */
export function renderBody(p: HandoffPacket): string {
  // Text from a model must not mention people, link issues or open HTML that hides something.
  const plain = (text: string): string => text.replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;')).replace(/@(?=[A-Za-z0-9])/g, '@\u200b').replace(/#(?=\d)/g, '#\u200b').replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=\s*:?\s*(?:#|https?:))/gi, '$1\u200b');
  const list = (items: string[]): string => items.map((i) => `- ${plain(i).replace(/\s+/g, ' ')}`).join('\n');
  return [
    '## Objective', plain(p.summary), `${p.purpose === 'main_repair' ? 'Repairs main. ' : ''}Closes #${p.issue}`,
    '## Files changed', p.patch.files.map((f) => `- \`${f.path.replace(/`/g, '')}\` (${f.before === null ? 'new' : f.after === null ? 'deleted' : 'changed'})`).join('\n'),
    '## Testing', p.receipts.map((r) => `- ${r.type}: ${plain(r.name)}, receipt \`${r.digest}\``).join('\n'), 'These runs used a copy of the base commit. The checks of this repository have not run yet.',
    '## Risks', list([...p.securityNotes, ...p.limitations]), `Rollback: ${plain(p.rollback)}`,
    '## Review requested', `Independent review \`${p.review.digest}\` by \`${p.review.reviewerId}\` accepted patch \`${p.patch.digest}\` on base \`${p.base.sha}\`. A person must still review and land this draft.`,
    `Packet \`${p.digest}\``,
  ].join('\n\n');
}
