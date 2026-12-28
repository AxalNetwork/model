import { digestOf, parseUtc, type Clock } from '#shared';
import { refuse, type HandoffConfig, type HandoffPacket, type HandoffRefusal, type LiveCheck, type LiveRules, type ProductState } from './contract.ts';

/** Identity of the rules. Order does not matter; any change of content does. */
export const rulesDigestOf = (r: LiveRules): string => digestOf({
  branch: r.branch, requiresPullRequest: r.requiresPullRequest, requiredApprovals: r.requiredApprovals, requiresMergeQueue: r.requiresMergeQueue, strictUpToDate: r.strictUpToDate,
  requiredChecks: r.requiredChecks.map((c) => `${c.context}\n${c.appId ?? ''}`).sort(),
});

export type CheckState = 'satisfied' | 'missing' | 'wrong_app' | 'pending' | 'failed' | 'skipped';
/**
 * State of each required check on exactly one commit. A check counts only with the right name, the right
 * app and this commit. When it ran more than once, the newest run decides, even if an older one passed.
 */
export function requiredChecks(rules: LiveRules, checks: readonly LiveCheck[], sha: string, fallbackAppId: number | null): { context: string; state: CheckState }[] {
  return rules.requiredChecks.map(({ context, appId }) => {
    const app = appId ?? fallbackAppId;
    const named = checks.filter((c) => c.name === context && c.headSha === sha);
    const ours = named.filter((c) => app !== null && c.appId === app).sort((a, b) => (b.checkId ?? 0) - (a.checkId ?? 0));
    // Several runs without an order: the worst one decides.
    const ordered = ours.length > 1 && (ours.some((c) => c.checkId === undefined) || new Set(ours.map((c) => c.checkId)).size < ours.length) ? [...ours].sort((a, b) => Number(a.conclusion === 'success') - Number(b.conclusion === 'success')) : ours;
    const newest = ordered[0];
    const state: CheckState = !newest ? (named.length ? 'wrong_app' : 'missing') : newest.status !== 'completed' ? 'pending' : newest.conclusion === 'success' ? 'satisfied' : newest.conclusion === 'skipped' || newest.conclusion === 'neutral' ? 'skipped' : 'failed';
    return { context, state };
  });
}
const CODE: Record<Exclude<CheckState, 'satisfied'>, HandoffRefusal> = { missing: 'CHECK_MISSING', wrong_app: 'CHECK_WRONG_APP', pending: 'CHECK_PENDING', failed: 'CHECK_FAILED', skipped: 'CHECK_SKIPPED' };

/** The product state must be complete and recent, or it says nothing. */
export function assertReadable(state: ProductState, config: HandoffConfig, clock: Clock): void {
  if (state.repository !== config.repository || !state.complete) refuse('STATE_UNAVAILABLE', 'the product state is incomplete');
  const age = clock.nowMs() - parseUtc(state.readAt);
  if (!(age >= -5000 && age <= config.maxStateAgeMs)) refuse('STATE_STALE', 'the product state is too old');
  if (state.rules.branch !== state.main.branch || !state.rules.requiresPullRequest || state.rules.requiredChecks.length === 0) refuse('RULES_INCOMPLETE', 'the branch rules do not protect the branch as expected');
}

/** Everything about the product that can block a draft. */
export function assertAdmissible(packet: HandoffPacket, state: ProductState, config: HandoffConfig, clock: Clock): void {
  assertReadable(state, config, clock);
  if (packet.branch === state.main.branch) refuse('BRANCH_NOT_ALLOWED', 'the branch is the default branch');
  if (packet.base.branch !== state.main.branch || packet.base.sha !== state.main.sha) refuse('MAIN_MOVED', 'main moved since the change was tested and reviewed');
  if (rulesDigestOf(state.rules) !== packet.rulesDigest) refuse('RULES_CHANGED', 'the branch rules changed since the packet was made');
  if (state.issue.number !== packet.issue || state.issue.state !== 'open') refuse('ISSUE_NOT_OPEN', 'the product issue is not open');
  if (state.claim && state.claim.holder !== config.claimHolder) refuse('CLAIMED_ELSEWHERE', 'somebody else holds the product claim on this issue');
  const open = state.pulls.filter((p) => p.state === 'open');
  if (open.some((p) => p.closes.includes(packet.issue) || p.headRef === packet.branch)) refuse('EXISTING_WORK', 'an open pull request already covers this issue');

  if (packet.purpose === 'main_repair') {
    // Product rule: exactly one repair pull request while main is red. Extend that one instead.
    if (!state.redMain) refuse('MAIN_NOT_RED', 'there is no open alert to repair');
    if (state.redMain?.repairPull != null || open.some((p) => p.headRef.startsWith('repair/'))) refuse('REPAIR_EXISTS', 'the one allowed repair exists already');
    return;
  }
  if (state.redMain) refuse('MAIN_RED', 'main is red, so new work would inherit the failure');
  for (const { context, state: s } of requiredChecks(state.rules, state.checks, packet.base.sha, config.fallbackAppId)) if (s !== 'satisfied') refuse(CODE[s], `the base commit has no trusted success for "${context}"`);
}

export const STAGES = ['pr_head', 'integration_candidate', 'admission', 'migration', 'publication', 'worker_receipt', 'pages_receipt'] as const;
export type Stage = (typeof STAGES)[number];
export type StageReport = { stage: Stage; state: 'satisfied' | 'not_satisfied' | 'pending' | 'not_required' | 'unavailable'; sha: string | null; reason: string };
/** What the product's own release process reported about one stage, for one commit. */
export type StageEvidence = { stage: Exclude<Stage, 'pr_head'>; sha: string; result: 'success' | 'failure' | 'pending' };

/**
 * Reports the path of a draft to production, one stage at a time. No stage follows from another: green
 * checks on the head say nothing about the merged result, and a deployment to one host says nothing
 * about the other. This only reads. Every stage after the draft belongs to people and to the product.
 */
export function stageReport(input: { packet: HandoffPacket; draft: { number: number; headSha: string }; state: ProductState; evidence: StageEvidence[]; config: HandoffConfig; clock: Clock }): StageReport[] {
  const { packet, draft, state, evidence, config, clock } = input;
  assertReadable(state, config, clock);
  const pull = state.pulls.find((p) => p.number === draft.number);
  const at = (stage: Stage, s: StageReport['state'], sha: string | null, reason: string): StageReport => ({ stage, state: s, sha, reason });
  const head = ((): StageReport => {
    if (!pull) return at('pr_head', 'unavailable', null, 'the pull request was not found');
    if (pull.headSha !== draft.headSha) return at('pr_head', 'not_satisfied', pull.headSha, 'HEAD_MISMATCH: the head is not the commit of this packet, so its tests and review do not cover it');
    const open = requiredChecks(state.rules, state.checks, pull.headSha, config.fallbackAppId).filter((c) => c.state !== 'satisfied');
    if (!open.length) return at('pr_head', 'satisfied', pull.headSha, 'every required check passed on this commit');
    return at('pr_head', open.every((c) => c.state === 'pending') ? 'pending' : 'not_satisfied', pull.headSha, open.map((c) => `${c.context}: ${c.state}`).join('; '));
  })();
  const migrates = packet.patch.files.some((f) => isMigration(f.path));
  return [head, ...STAGES.slice(1).map((stage): StageReport => {
    if (stage === 'integration_candidate' && !state.rules.requiresMergeQueue) return at(stage, 'not_required', null, 'the live rules require no merge queue');
    if (stage === 'migration' && !migrates) return at(stage, 'not_required', null, 'the change contains no migration');
    const found = evidence.filter((e) => e.stage === stage);
    const [only] = found;
    if (!only || found.length > 1) return at(stage, 'unavailable', null, found.length ? 'the evidence is ambiguous' : 'no evidence was supplied');
    return at(stage, only.result === 'success' ? 'satisfied' : only.result === 'pending' ? 'pending' : 'not_satisfied', only.sha, 'reported by the product for this commit');
  })];
}
export const isMigration = (path: string): boolean => /(?:^|\/)migrations\/.+\.sql$/i.test(path);
