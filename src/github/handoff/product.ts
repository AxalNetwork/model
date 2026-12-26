import { AxalError, nowUtc, parseUtc, toUtc, type Clock } from '#shared';
import type { ClaimState } from '../../planning/spec/index.ts';
import { syncChecks, syncIssues, syncPull, syncPulls, syncRules, type CheckRecord, type EvidenceStore, type IssueRecord, type PullRecord, type ReadOnlyGitHub, type RequiredRulesRecord } from '../read/index.ts';
import type { ProductReader, ProductState } from './contract.ts';

/** What GitHub's metadata reader (#10) does not read. A host takes it from the mirror (#7) and from the claim refs. */
export type ProductFacts = {
  observedAt: string;
  main: { branch: string; sha: string };
  /** Null only when the claim ref was looked up and does not exist. A claim that cannot be read is `unknown`. */
  claim: ClaimState | null;
  /** `unknown` when the alert could not be read. It is never taken for "main is green". */
  redMain: ProductState['redMain'] | 'unknown';
};
export type EvidenceReaderOptions = { github: ReadOnlyGitHub; store: EvidenceStore; clock: Clock; facts: (repository: string, issue: number) => Promise<ProductFacts>; maxPages?: number };

/** Redaction can make two names look alike. The digest of the original keeps them apart. */
const exact = (name: string, digest?: string): string => (digest === undefined ? name : `${name} [${digest}]`);

/**
 * Reads the product anew for each question and joins the answers to one state. Every gap, a rule that is not evaluated,
 * an unreadable claim, and a main branch that moved while we read all make it incomplete, and then the handoff stops.
 */
export class EvidenceProductReader implements ProductReader {
  readonly #o: EvidenceReaderOptions;
  constructor(options: EvidenceReaderOptions) { this.#o = options; }

  async read(repository: string, issue: number): Promise<ProductState> {
    const { github, store, clock, facts, maxPages } = this.#o;
    if (repository !== github.repository || repository !== store.repository) throw new AxalError('STATE_UNAVAILABLE', 'this reader is for another repository');
    const startedAt = nowUtc(clock), options = { github, store, clock, ...(maxPages ? { maxPages } : {}) };
    const before = await facts(repository, issue), { branch, sha } = before.main;
    const reports = [await syncIssues(options), await syncPulls(options), await syncRules(options, branch), await syncChecks(options, sha)];
    const open = store.current<PullRecord>('pull').filter((p) => p.state === 'open' && p.closes.includes(issue));
    for (const p of open) reports.push(await syncPull(options, p.number), await syncChecks(options, p.headSha));
    const after = await facts(repository, issue);

    const rules = store.one<RequiredRulesRecord>('required-rules', branch);
    const known = store.current<IssueRecord>('issue').find((i) => i.number === issue);
    const { claim, redMain } = after;
    const complete = reports.every((r) => r.coverage.complete) && rules !== null && !rules.unevaluated?.length && known !== undefined
      && before.main.sha === after.main.sha && before.main.branch === after.main.branch && (claim === null || (claim.issue === issue && claim.state === 'held')) && redMain !== 'unknown';
    return {
      repository, complete, readAt: toUtc(Math.min(...[startedAt, before.observedAt, after.observedAt].map(parseUtc))), main: after.main,
      rules: {
        branch, requiredChecks: (rules?.requiredChecks ?? []).map((c) => ({ context: exact(c.context, c.contextDigest), appId: c.appId })), requiresPullRequest: rules?.requiresPullRequest ?? false,
        requiredApprovals: rules?.requiredApprovals ?? 0, requiresMergeQueue: rules?.requiresMergeQueue ?? false, strictUpToDate: rules?.strictUpToDate ?? false,
      },
      checks: [sha, ...open.map((p) => p.headSha)].flatMap((head) => store.onCommit<CheckRecord>('check', head)).map((c) => ({ name: exact(c.name, c.nameDigest), appId: c.appId, headSha: c.headSha, status: c.status, conclusion: c.conclusion, checkId: c.checkId })),
      pulls: store.current<PullRecord>('pull').map(({ number, state, draft, headSha, baseRef, headRef, closes }) => ({ number, state, draft, headSha, baseRef, headRef, closes })),
      issue: { number: issue, state: known?.state ?? 'closed' }, claim: claim?.state === 'held' ? { holder: claim.slot } : null, redMain: redMain === 'unknown' ? null : redMain,
    };
  }
}
