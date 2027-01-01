import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AxalError, systemClock } from '#shared';
import { digestOf, IntakeError, sha256 } from './canonical.ts';
import { buildManifest, sanitizedSummary } from './manifest.ts';
import type { Authority, OpenedExport } from './export.ts';
import { draftPairReview, openTrust, pairPacket, registerDigest, scopeDigest, verifyPairReviews, type PairPacket, type PairReview, type PairTrust } from './pair-review.ts';
import { privateDir, readPrivate, writePrivate } from './private-output.ts';
import type { Scope } from './provenance.ts';
import { reconcile } from './reconcile.ts';
import { readTab, type Tab, type TabConfig } from './register.ts';
import type { LedgerEntry } from './revocations.ts';
import { draftRightsApproval, signedDecisions } from './rights-approval.ts';
import { checkRightsReviewers } from './rights-reviewers.ts';
import { successionIssues, type SuccessionReason } from './supersession.ts';
import type { Observation, RightsDecision } from './types.ts';
import { keepWithdrawn, openWithdrawn, withdrawnHead, type WithdrawnHead } from './withdrawn-reviews.ts';
import { readXlsx } from './xlsx.ts';

/**
 * node src/intake/cli.ts count     --register register.xlsx --config config.json
 * node src/intake/cli.ts reconcile --register register.xlsx --config config.json --private-out <folder> [--reviews reviews.json --reviewers reviewers.json]
 * node src/intake/cli.ts verify    --register register.xlsx --config config.json --reviews reviews.json --reviewers reviewers.json
 * node src/intake/cli.ts pairs     --register register.xlsx --config config.json --private-out <folder> --reviewers reviewers.json --as <principal>
 * node src/intake/cli.ts rights    --config config.json --private-out <folder> --reviewers reviewers.json --as <principal>
 * node src/intake/cli.ts draft     --packet pairs.json --decided decided.json --private-out <folder> --reviewers reviewers.json --as <principal>
 *
 * The private folder, reviews and packets have to lie outside Git. Standard output is counts and digests. Rows, ids and locators go to the private folder only.
 * AXAL_REVIEWERS_SHA256 holds the digest of `reviewers.json`. AXAL_WITHDRAWN_REVIEWS_SEEN holds the last `withdrawnReviews` that a run printed, so
 * that an old copy of `withdrawn-reviews.json`, which is kept beside `reviewers.json`, is refused. No command opens a source or holds a private key.
 */
export type IntakeConfig = {
  asOf: string; purpose: string; scope: Scope; resource: TabConfig; evidence: TabConfig;
  observations?: Observation[]; decisions?: RightsDecision[]; revocations?: LedgerEntry[];
  /** The form used before reviews were signed. Each line is refused as `unsigned`. */ adjudications?: unknown[];
  /** Count an approval only if the list of reviewers shows two people under different controllers, and it names this project. */ knownReviewersOnly?: boolean;
  /** Signed lists of approvals, see `rights-approval.ts`. */ rightsApprovals?: unknown[];
};
/** The reviews are asked for again before the manifest leaves, so one that is taken back meanwhile does not count. */
export type PairReviews = { trust: PairTrust; reviews: () => readonly unknown[]; /** Every withdrawal seen, including approvals in the current config. */ withdrawn?: (approvals?: readonly unknown[]) => ReadonlySet<string>; /** Where the record of them ends. */ head?: () => WithdrawnHead };

/** The decisions of a config that count, after the names and signatures behind them were checked. */
export const rightsIn = (c: Pick<IntakeConfig, 'decisions' | 'knownReviewersOnly' | 'rightsApprovals'>, trust: PairTrust | null, refresh?: PairReviews['withdrawn']) =>
  checkRightsReviewers(c.decisions ?? [], trust && refresh ? { ...trust, withdrawn: refresh(c.rightsApprovals) } : trust, { strict: c.knownReviewersOnly, approvals: c.rightsApprovals });

export function runIntake(tabs: Tab[], cfg: IntakeConfig, beforeReading = false, by: PairReviews | null = null) {
  const r = readTab(tabs, cfg.resource), e = readTab(tabs, cfg.evidence);
  const at = { register: registerDigest(r.rows, e.rows), scope: scopeDigest(cfg.scope), purpose: cfg.purpose, asOf: cfg.asOf };
  const verify = () => verifyPairReviews([...(cfg.adjudications ?? []).map(() => null), ...(by?.reviews() ?? [])], by?.trust ?? null, at);
  const verified = verify(), reconciliation = reconcile(r.rows, e.rows, verified);
  const currentRights = () => rightsIn(cfg, by?.trust ?? null, by?.withdrawn);
  const rights = currentRights();
  const manifest = buildManifest({ reconciliation, observations: cfg.observations ?? [], scope: cfg.scope, decisions: rights.decisions, revocations: cfg.revocations ?? [], purpose: cfg.purpose, asOf: cfg.asOf, beforeReading });
  const summary = { ...sanitizedSummary(reconciliation, manifest), blankRows: r.blankRows + e.blankRows, unapprovedColumnsDropped: r.unapprovedColumns + e.unapprovedColumns };
  if (digestOf(verify()) !== digestOf(verified) || digestOf(currentRights()) !== digestOf(rights)) throw new IntakeError('a review changed while the manifest was made; run again');
  const listed = new Set(manifest.entries.map((x) => x.locator)), succession = successionIssues(reconciliation, (l) => listed.has(l));
  return { reconciliation, manifest, summary, at, succession, rightsReviewers: { refused: rights.refused, unproven: rights.unproven, unsigned: rights.unsigned, refusedSignatures: rights.refusedSignatures } };
}

/** Two passes over an export: what the index and the register say decides which files are opened, and only then are digests taken. */
export function runExport(tabs: Tab[], cfg: Omit<IntakeConfig, 'observations'>, e: OpenedExport, a: Authority, by: PairReviews | null = null) {
  const first = runIntake(tabs, { ...cfg, observations: e.observations }, true, by);
  const withdrawnReviews = by?.withdrawn || a.withdrawnReviews
    ? () => new Set([...(a.withdrawnReviews?.() ?? []), ...(by?.withdrawn?.(cfg.rightsApprovals) ?? [])]) : undefined;
  const { observations, notOpened } = e.pin(first.manifest, withdrawnReviews ? { ...a, withdrawnReviews } : a);
  return { ...runIntake(tabs, { ...cfg, observations }, false, by), notOpened };
}

const json = (path: string): unknown => JSON.parse(readPrivate(path).toString('utf8'));
export const WITHDRAWN = 'withdrawn-reviews.json';
/**
 * Signed reviews and the list of people who may sign. Without the pin of the host the list is worth nothing. A withdrawal is written down beside
 * the list the first time it is seen, so that an older `reviews.json` or `reviewers.json` does not put the review in force again.
 */
export function openPairReviews(reviews: string | undefined, reviewers: string | undefined, pin = process.env['AXAL_REVIEWERS_SHA256'] ?? '', clock = systemClock, seen = process.env['AXAL_WITHDRAWN_REVIEWS_SEEN'] ?? ''): PairReviews | null {
  // A host that pinned a list relies on it. Leaving it out must not be the way around what it demands.
  if (!reviewers) { if (reviews || pin) throw new IntakeError(reviews ? 'reviews need the list of reviewers' : 'the host approved a list of reviewers, so --reviewers is required'); return null; }
  const base = openTrust(readPrivate(reviewers), pin, sha256, clock), withdrawn = new Set(base.withdrawn), trust = { ...base, withdrawn }, record = join(dirname(reviewers), WITHDRAWN);
  let latest = seen;
  const stored = () => {
    const entries = openWithdrawn(existsSync(record) ? json(record) : null, latest);
    const h = withdrawnHead(entries);
    latest = `${h.seq}:${h.digest}`;
    return entries;
  };
  const read = (approvals: readonly unknown[] = []) => {
    const x = reviews ? json(reviews) : [];
    if (!Array.isArray(x)) throw new IntakeError('the reviews are not a list');
    const old = stored();
    let now = keepWithdrawn(old, x, base, clock, approvals);
    // Written before anybody relies on it. If it cannot be written, there is no run.
    if (now !== old) {
      const dir = privateDir(dirname(reviewers)), lock = join(dir, `${WITHDRAWN}.lock`);
      let fd: number;
      try { fd = openSync(lock, 'wx', 0o600); } catch { throw new IntakeError('the withdrawal history cannot be locked; verify the private ledger before trying again'); }
      try {
        const current = stored();
        now = keepWithdrawn(current, x, base, clock, approvals);
        if (now !== current) writePrivate(dir, WITHDRAWN, { schemaVersion: 'intake-withdrawn-reviews/1', entries: now });
        const h = withdrawnHead(now);
        latest = `${h.seq}:${h.digest}`;
      } finally { closeSync(fd); unlinkSync(lock); }
    }
    for (const e of now) withdrawn.add(e.review);
    return x;
  };
  return { trust, reviews: read, withdrawn: (approvals) => { read(approvals); return withdrawn; }, head: () => withdrawnHead(stored()) };
}

/** The form that AXAL_WITHDRAWN_REVIEWS_SEEN takes. */
const seenAs = (by: PairReviews | null): string => { const h = by?.head?.() ?? { seq: 0, digest: 'genesis' }; return `${h.seq}:${h.digest}`; };
function main(argv: string[]): number {
  const { positionals: [command = ''], values: v } = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(['register', 'config', 'private-out', 'reviews', 'reviewers', 'as', 'packet', 'decided'].map((k) => [k, { type: 'string' as const }])) });
  const needs: Record<string, string[]> = { count: ['register', 'config'], reconcile: ['register', 'config', 'private-out'], verify: ['register', 'config', 'reviews', 'reviewers'], pairs: ['register', 'config', 'private-out', 'reviewers', 'as'], draft: ['packet', 'decided', 'private-out', 'reviewers', 'as'], rights: ['config', 'private-out', 'reviewers', 'as'] };
  if (!needs[command]?.every((k) => v[k])) { console.error('usage: cli.ts count|reconcile|verify|pairs|draft|rights, see the top of the file for the options'); return 2; }
  const by = openPairReviews(v['reviews'] as string, v['reviewers'] as string), as = v['as'] as string;
  if (command === 'draft') {
    const decided = json(v['decided'] as string) as { decidedAt: string; expiresAt: string; pairs: PairReview['pairs'] };
    const review = draftPairReview(json(v['packet'] as string) as PairPacket, { reviewer: as, ...decided }, by!.trust);
    writePrivate(privateDir(v['private-out'] as string), 'review.json', review);
    console.log(JSON.stringify({ toSign: { purpose: 'review', project: review.project, digest: review.digest }, pairs: review.pairs.length }, null, 2));
    return 0;
  }
  if (command === 'rights') {
    const c = json(v['config'] as string) as IntakeConfig;
    by!.withdrawn?.(c.rightsApprovals);
    const { has, isWithdrawn } = signedDecisions(c.rightsApprovals ?? [], by!.trust), open = (c.decisions ?? []).filter((d) => d.verdict === 'allow' && d.reviewer === as && !has(d) && !isWithdrawn(d));
    if (!open.length) { console.log(JSON.stringify({ toSign: null, decisions: 0 }, null, 2)); return 0; }
    const approval = draftRightsApproval(open, as, by!.trust);
    // The reviewer signs digests, so the decisions behind them lie beside the approval, to be read first.
    writePrivate(privateDir(v['private-out'] as string), 'rights-approval.json', { approval, decisions: open });
    console.log(JSON.stringify({ toSign: { purpose: 'review', project: approval.project, digest: approval.digest }, decisions: open.length }, null, 2));
    return 0;
  }
  const bytes = readFileSync(v['register'] as string), tabs: Tab[] = bytes[0] === 0x50 ? readXlsx(bytes) : (JSON.parse(bytes.toString('utf8')) as { tabs: Tab[] }).tabs;
  const { reconciliation: rec, manifest, summary, at, succession, rightsReviewers } = runIntake(tabs, JSON.parse(readFileSync(v['config'] as string, 'utf8')) as IntakeConfig, false, by);
  if (command === 'count') console.log(JSON.stringify({ counts: summary.counts, everyRowHasOneDisposition: summary.everyRowHasOneDisposition }, null, 2));
  else if (command === 'verify') console.log(JSON.stringify({ settledPairs: rec.links.filter((l) => l.basis === 'adjudicated').length, openPairs: summary.counts.candidatePairs, refused: summary.rejectedAdjudications, withdrawnReviews: seenAs(by) }, null, 2));
  else if (command === 'pairs') {
    writePrivate(privateDir(v['private-out'] as string), 'pairs.json', pairPacket(rec.candidates, at, by!.trust, as));
    console.log(JSON.stringify({ openPairs: rec.candidates.length, register: at.register }, null, 2));
  } else {
    const out = privateDir(v['private-out'] as string);
    writePrivate(out, 'manifest.json', manifest); writePrivate(out, 'reconciliation.json', rec); writePrivate(out, 'summary.json', summary); writePrivate(out, 'succession.json', succession);
    const issues: Partial<Record<SuccessionReason, number>> = {};
    for (const i of succession) issues[i.reason] = (issues[i.reason] ?? 0) + 1;
    console.log(JSON.stringify({ ...summary, succession: issues, rightsReviewers, ...(by ? { withdrawnReviews: seenAs(by) } : {}) }, null, 2));
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Only fixed texts are printed. Anything else could quote a private file.
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`intake failed: ${e instanceof SyntaxError ? 'input is not valid JSON' : e instanceof AxalError ? e.message : 'an input could not be read'}`); process.exitCode = 1; }
}
