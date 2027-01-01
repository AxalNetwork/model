import { deriveId, digestOf, nowUtc, parseUtc, scanValue, testRunProblem, toUtc, validateRecord, type Clock, type TestRef } from '#shared';
import { bodyDigest, isSafePath, withDigest, type PolicyEngine } from '../../../security/index.ts';
import { packetIssues, refuse, type HandoffBundle, type HandoffConfig, type HandoffPacket, type ReceiptEvidence } from './contract.ts';
import { isMigration } from './live.ts';
import { candidateTree, isReplay } from './replay.ts';
import { isJudgment, JUDGE_COMMAND, judgmentProblem } from '../../sandbox/index.ts';
import { verifyReplay, type ReplayReceipt, type ReplaySubject } from '../../runner/index.ts';

const DAY = 86_400_000;
/**
 * Files that a change from this system may never touch. Workflows and agent rules decide who may do
 * what in the product, and the change log has its own owner there.
 */
const CLOSED_PATHS = /(?:^|\/)(?:\.github|\.git(?:modules|attributes)?|\.claude|\.codex|\.agents|\.mcp\.json)(?:\/|$)|(?:^|\/)(?:(?:AGENTS|CLAUDE)\.md|CODEOWNERS)$|^CHANGELOG\.md$/i;

export type PacketDraft = Pick<HandoffPacket, 'taskId' | 'purpose' | 'authorId' | 'issue' | 'base' | 'branch' | 'patch' | 'rulesDigest' | 'title' | 'summary' | 'limitations' | 'securityNotes' | 'rollback'> & { ttlMs?: number };

/** One change for one issue on one base always has the same id, whoever prepares it and whenever. */
export const packetIdOf = (p: { repository: string; issue: number; base: { sha: string }; patch: { digest: string } }): string => deriveId('art', 'handoff', p.repository, p.issue, p.base.sha, p.patch.digest);

/** The digest that the sandbox gave to exactly these files on exactly this commit. */
export const patchDigestOf = (sourceSha: string, { baseTreeDigest, files }: Pick<HandoffPacket['patch'], 'baseTreeDigest' | 'files'>): string => digestOf({ schemaVersion: '1.0.0', kind: 'PatchManifest', sourceSha, baseTreeDigest, files });

/** What a run proves, from the subject that the runner signed. */
function evidenceOf({ subject }: ReceiptEvidence, patch: HandoffPacket['patch'], config: HandoffConfig): { type: 'test' | 'security'; name: string; tests: string[]; expected: TestRef[] } {
  if (isReplay(subject)) {
    const { expected, observed } = subject as unknown as ReplaySubject;
    // Only names for the reader. `checkReceipt` proves them against the case that this host asked for.
    let tests: string[] = [];
    try { tests = expected.map(({ name }) => `${observed.after.find((r) => r.name === name)!.file} > ${name}`).sort(); } catch { /* a subject of another shape */ }
    return tests.length ? { type: 'test', name: 'signed replay', tests, expected: [] } : refuse('RECEIPT_WITHOUT_TESTS', 'a replay does not say which tests had to pass');
  }
  const { commandId, files, expected } = subject;
  if (commandId !== 'node.test') return refuse('RECEIPT_MISSING', 'a receipt is not about a test run');
  if (!Array.isArray(files) || !files.length || !files.every((f) => typeof f === 'string')) return refuse('RECEIPT_MISSING', 'a receipt names no test file');
  const isRef = (e: Partial<TestRef> | null): e is TestRef => typeof e?.name === 'string' && typeof e.file === 'string' && files.includes(e.file);
  if (!Array.isArray(expected) || !expected.length || !expected.every(isRef)) return refuse('RECEIPT_WITHOUT_TESTS', 'a receipt does not say which tests had to pass');
  const changed = new Set(patch.files.map((f) => f.path));
  const required = (f: string): readonly string[] => (Object.hasOwn(config.securityTests, f) ? config.securityTests[f]! : []);
  const security = files.every((f) => required(f).length > 0 && !changed.has(f));
  const all = new Map([...expected, ...files.flatMap((file) => required(file).map((name) => ({ file, name })))].map((e) => [`${e.file} > ${e.name}`, { file: e.file, name: e.name }]));
  return { type: security ? 'security' : 'test', name: `node.test ${files.join(' ')}`.slice(0, 200), tests: [...all.keys()].sort(), expected: [...all.values()] };
}

/** What the outside judge said, for the reader of the packet. `checkJudgment` proves it. */
function judgmentOf(evidence: HandoffBundle['judgment'], issue: number, sourceSha: string, config: HandoffConfig): HandoffPacket['judgment'] {
  const wanted = config.judge(issue, sourceSha) ?? refuse('JUDGMENT_MISSING', 'nobody has set cases for the outside judge');
  const { before, after } = evidence ?? refuse('JUDGMENT_MISSING', 'the change was not judged outside the guest');
  const judged = before?.result?.['judged'];
  if (!after || !isJudgment(judged, wanted)) return refuse('JUDGMENT_MISSING', 'the base was not judged on the wanted cases');
  const failedBefore = judged.outcomes.filter((o) => o.outcome === 'wrong').map((o) => o.id);
  if (!failedBefore.length) refuse('JUDGMENT_REFUSED', 'the base already answers every case, so they show nothing about this change');
  const link = ({ record }: ReceiptEvidence) => ({ id: record.id, digest: record.digest });
  return { inventory: wanted.inventory, cases: [...wanted.cases], failedBefore, before: link(before), after: link(after) };
}

/** Puts the evidence together. It grants nothing: `verifyBundle` decides whether the packet holds. */
export function buildPacket(draft: PacketDraft, evidence: Pick<HandoffBundle, 'receipts' | 'judgment' | 'review'>, context: { engine: PolicyEngine; config: HandoffConfig; clock: Clock }): HandoffBundle {
  const { ttlMs = DAY / 2, ...body } = draft;
  const { engine, config, clock } = context;
  const { record: review } = evidence.review;
  const packet = withDigest({
    schemaVersion: '3.0.0', kind: 'HandoffPacket', id: packetIdOf({ repository: config.repository, ...draft }), project: engine.project, repository: config.repository, sourceSha: draft.base.sha, policyVersion: engine.policy.version, createdAt: nowUtc(clock), expiresAt: toUtc(clock.nowMs() + ttlMs), ...body,
    receipts: evidence.receipts.map((e) => { const { expected: _expected, ...proves } = evidenceOf(e, draft.patch, config); return { ...proves, id: e.record.id, digest: e.record.digest }; }), judgment: judgmentOf(evidence.judgment, draft.issue, draft.base.sha, config), review: { id: review.id, digest: review.digest, reviewerId: review.actor.id },
  } as Omit<HandoffPacket, 'digest'>);
  return { packet, receipts: evidence.receipts, judgment: evidence.judgment, review: evidence.review };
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
  if (p.patch.digest !== patchDigestOf(p.sourceSha, p.patch)) refuse('PACKET_CHANGED', 'the listed files are not the ones that were tested');
  if (scanValue(p).length) refuse('PACKET_UNSAFE', 'the packet contains what looks like a secret or a private link');
  if (!['test', 'security'].every((type) => p.receipts.some((r) => r.type === type)) || bundle.receipts.length !== p.receipts.length) refuse('RECEIPT_MISSING', 'test and security evidence are both needed');
  if (new Set(p.receipts.map((r) => r.id)).size !== p.receipts.length) refuse('RECEIPT_MISSING', 'one receipt is listed twice');
  p.receipts.forEach((listed, i) => {
    const e = bundle.receipts[i];
    const proves = e && evidenceOf(e, p.patch, config);
    if (!e || proves?.type !== listed.type || proves.name !== listed.name || digestOf(proves.tests) !== digestOf(listed.tests) || e.record.id !== listed.id || e.record.digest !== listed.digest) return refuse('RECEIPT_MISSING', 'a listed receipt was not supplied');
    checkReceipt(e, proves.expected, p, context);
  });
  if (new Set(bundle.receipts.map((e) => candidateTree(e.subject))).size !== 1) refuse('RECEIPT_OTHER_CHANGE', 'the receipts are about different trees');
  checkJudgment(bundle, context);
  checkReview(bundle, context);
}

/** The judge must have seen the base fail and the change pass, on the cases that this host wants now. */
function checkJudgment({ packet: p, receipts, judgment }: HandoffBundle, context: { engine: PolicyEngine; config: HandoffConfig; clock: Clock }): void {
  if (digestOf(judgmentOf(judgment, p.issue, p.sourceSha, context.config)) !== digestOf(p.judgment)) refuse('JUDGMENT_MISSING', 'the judgment is not the one that the packet lists');
  const { before, after } = judgment;
  for (const [e, patchDigest, tree] of [[before, patchDigestOf(p.sourceSha, { baseTreeDigest: p.patch.baseTreeDigest, files: [] }), p.patch.baseTreeDigest], [after, p.patch.digest, candidateTree(receipts[0]!.subject)]] as const) {
    checkRunner(e, patchDigest, p, context);
    if (e.subject['commandId'] !== JUDGE_COMMAND || (e.subject['judge'] as { inventory?: unknown } | undefined)?.inventory !== p.judgment.inventory) refuse('JUDGMENT_REFUSED', 'a receipt is not from the judge with these cases');
    if (e.subject['treeDigest'] !== tree) refuse('RECEIPT_OTHER_CHANGE', 'the judge saw another tree');
    if (e.record.exitCode !== 0 || e.record.evidenceState !== 'observed' || digestOf(e.result ?? null) !== e.record.outputDigest) refuse('JUDGMENT_REFUSED', 'a judged run did not end properly');
  }
  if (before.record.status !== 'failed' || before.record.error?.code !== 'ANSWERS_WRONG') refuse('JUDGMENT_REFUSED', 'the run on the base ended for another reason');
  if (after.record.status !== 'succeeded' || judgmentProblem(after.result?.['judged'], p.judgment)) refuse('JUDGMENT_REFUSED', 'the change does not answer every case correctly');
}

/** A recent receipt about this patch on this base, signed by a runner that is not the author. */
function checkRunner(e: ReceiptEvidence, patchDigest: string, p: HandoffPacket, { engine, clock }: { engine: PolicyEngine; clock: Clock }): void {
  const r = e.record;
  if (!validateRecord(r, { kind: 'OperationReceipt', project: p.project }).ok) refuse('RECEIPT_FORGED', 'a receipt is not a valid record');
  // Only a runner's own key counts. The author of a change cannot vouch for its tests.
  const runner = engine.directory.get(r.actor.id);
  if (r.actor.type !== 'tool' || !runner?.active || !runner.roles.includes('test') || r.actor.id === p.authorId || engine.signatureRefusal(e.attestation, { purpose: 'receipt', digest: r.digest, principalId: r.actor.id })) refuse('RECEIPT_FORGED', 'a receipt was not signed by a trusted runner');
  if (digestOf(e.subject) !== r.inputDigest || e.subject['patchDigest'] !== patchDigest || e.subject['sourceSha'] !== p.sourceSha || e.subject['baseTreeDigest'] !== p.patch.baseTreeDigest || typeof e.subject['treeDigest'] !== 'string' || r.taskId !== p.taskId || r.sourceSha !== p.sourceSha) refuse('RECEIPT_OTHER_CHANGE', 'a receipt is about another change');
  if (r.policyVersion !== p.policyVersion || clock.nowMs() - parseUtc(r.createdAt) > DAY || parseUtc(r.createdAt) > clock.nowMs() + 5000) refuse('RECEIPT_STALE', 'a receipt is too old');
}

/** The replay must be one that this host asked for, about this patch, and its steps and tests must show the repair themselves. */
function checkReplay(e: ReceiptEvidence, p: HandoffPacket, { engine, config, clock }: { engine: PolicyEngine; config: HandoffConfig; clock: Clock }): void {
  const subject = e.subject as unknown as ReplaySubject;
  const wanted = config.replays?.wanted(subject.challenge, p.patch.digest, p.id) ?? null;
  if (!wanted || wanted.patch.digest !== p.patch.digest || wanted.patch.base.digest !== p.patch.baseTreeDigest || wanted.patch.base.sha !== p.sourceSha) return refuse('REPLAY_UNKNOWN', 'this host did not ask for this replay, or it served another packet');
  const problems = verifyReplay(e as unknown as ReplayReceipt, { ...wanted, policyVersion: p.policyVersion, challenge: subject.challenge, now: nowUtc(clock) }, { engine, authorId: p.authorId, taskId: p.taskId });
  if (problems.length) refuse('REPLAY_REFUSED', `the replay proves nothing: ${problems.join(', ')}`);
}

function checkReceipt(e: ReceiptEvidence, expected: TestRef[], p: HandoffPacket, context: { engine: PolicyEngine; config: HandoffConfig; clock: Clock }): void {
  const r = e.record;
  if (isReplay(e.subject)) return checkReplay(e, p, context);
  checkRunner(e, p.patch.digest, p, context);
  if (r.status !== 'succeeded' || r.exitCode !== 0 || r.evidenceState !== 'observed') refuse('RECEIPT_NOT_PASSED', 'a required run did not pass');
  // The code under test chooses its own exit code. Only the named tests count.
  if (!e.result || digestOf(e.result) !== r.outputDigest || testRunProblem(expected, e.result['tests'])) refuse('RECEIPT_WITHOUT_TESTS', 'the receipt does not show that each named test passed');
}

function checkReview({ packet: p, review }: HandoffBundle, { engine, clock }: { engine: PolicyEngine; clock: Clock }): void {
  const r = review.record;
  if (!validateRecord(r, { kind: 'Review', project: p.project }).ok || r.id !== p.review.id || r.digest !== p.review.digest || r.actor.id !== p.review.reviewerId || engine.signatureRefusal(review.attestation, { purpose: 'review', digest: r.digest, principalId: r.actor.id })) refuse('REVIEW_FORGED', 'the review was not signed by the reviewer it names');
  const [author, reviewer] = [engine.directory.get(p.authorId), engine.directory.get(r.actor.id)];
  if (r.authorId !== p.authorId || !author || !reviewer?.active || !reviewer.roles.includes('review') || reviewer.roles.includes('write') || reviewer.id === author.id || reviewer.controller === author.controller) refuse('REVIEW_NOT_INDEPENDENT', 'the reviewer and the author answer to the same controller');
  // The directory never lets a writer review or approve. Naming somebody else as the author would step around that.
  if (!author?.roles.includes('write')) refuse('AUTHOR_NOT_A_WRITER', 'the named author may not write changes');
  if (r.verdict !== 'accepted') refuse('REVIEW_NOT_ACCEPTED', 'the review did not accept the change');
  if (r.subject.kind !== 'Artifact' || r.subject.digest !== p.patch.digest || r.sourceSha !== p.sourceSha || r.taskId !== p.taskId) refuse('REVIEW_OTHER_CHANGE', 'the review is about another change');
  if (r.policyVersion !== p.policyVersion || clock.nowMs() - parseUtc(r.createdAt) > DAY || parseUtc(r.createdAt) > clock.nowMs() + 5000) refuse('REVIEW_STALE', 'the review is too old');
  // The person who approves sees only the receipts of the packet, so the reviewer may not have relied on any other.
  if (r.checks.some((c) => c.receipt !== null && ![...p.receipts, p.judgment.before, p.judgment.after].some((x) => x.id === c.receipt?.id && x.digest === c.receipt.digest))) refuse('REVIEW_OTHER_EVIDENCE', 'the review relies on a receipt that is not in the packet');
}

/** Text from a model must not mention people, link or close issues, or open HTML that hides something. */
const quiet = (text: string): string => text.replace(/@(?=[A-Za-z0-9])/g, '@\u200b').replace(/#(?=\d)/g, '#\u200b').replace(/\bGH-(?=\d)/gi, '$&\u200b')
  .replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=\s*:?\s*(?:#|\[|https?:|GH-|[\w.-]+\/[\w.-]+#))/gi, '$1\u200b');
/** For Markdown. The ampersand goes first: `&#x40;name` would otherwise become a mention after every check. */
const plain = (text: string): string => quiet(text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
/** A title is plain text on GitHub, so it stays as it was approved. A squash merge can put it into a commit message. */
export const renderTitle = (p: Pick<HandoffPacket, 'title'>): string => quiet(p.title);

/** The pull request text, in the headings of the product's own template. */
export function renderBody(p: HandoffPacket): string {
  const list = (items: string[]): string => items.map((i) => `- ${plain(i).replace(/\s+/g, ' ')}`).join('\n');
  return [
    '## Objective', plain(p.summary), `${p.purpose === 'main_repair' ? 'Repairs main. ' : ''}Closes #${p.issue}`,
    '## Files changed', p.patch.files.map((f) => `- \`${f.path.replace(/`/g, '')}\` (${f.before === null ? 'new' : f.after === null ? 'deleted' : 'changed'}${f.executable ? ', executable' : ''})`).join('\n'),
    '## Testing', p.receipts.map((r) => `- ${r.type}: ${plain(r.name)}, receipt \`${r.digest}\`\n${r.tests.map((t) => `  - passed: ${plain(t).replace(/\s+/g, ' ')}`).join('\n')}`).join('\n'), `- judge outside the sandbox: ${p.judgment.cases.length} cases, receipts \`${p.judgment.before.digest}\` and \`${p.judgment.after.digest}\`\n${p.judgment.cases.map((c) => `  - ${p.judgment.failedBefore.includes(c) ? 'wrong before, right now' : 'right before and now'}: ${plain(c).replace(/\s+/g, ' ')}`).join('\n')}`,
    'These runs used a copy of the base commit. The checks of this repository have not run yet. The named tests ran beside the code, so hostile code could influence them. It could not influence the judge, which covers only its own cases.',
    '## Risks', list([...p.securityNotes, ...p.limitations]), `Rollback: ${plain(p.rollback)}`,
    '## Review requested', `Independent review \`${p.review.digest}\` by \`${p.review.reviewerId}\` accepted patch \`${p.patch.digest}\` on base \`${p.base.sha}\`. A person must still review and land this draft.`,
    `Packet \`${p.digest}\``,
  ].join('\n\n');
}
