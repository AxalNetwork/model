import { canonicalize, digestOf, nowUtc, openDatabase, validateRecord, type Clock, type Database, type Review, type Sha256Digest } from '#shared';
import { isRevoked, ledgerHead, privateFile, verifyLedger, type LedgerEntry } from '../intake/index.ts';
import { apart, authentic, type Trust } from './admission.ts';
import { EMPTY_FEEDBACK, feedbackInstant, feedbackLink, feedbackSubject, parseFeedback, rejectFeedback, type FeedbackEvent, type FeedbackHead, type OutcomeLabel, type Proposal, type Quality } from './feedback-event.ts';
import { assembleFeedbackSet, candidateManifest, metrics, type CandidateManifest, type CandidateMaterial, type FeedbackMetrics } from './feedback-report.ts';

const LIMIT = 10_000;
const migrations = [{ id: 1, name: 'reviewed feedback metadata', sql: `
  CREATE TABLE feedback_scope(scope TEXT PRIMARY KEY) STRICT;
  CREATE TABLE feedback_event(seq INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, attempt TEXT NOT NULL,
    origin TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, review TEXT NOT NULL, recorded TEXT NOT NULL, body TEXT NOT NULL) STRICT;
  CREATE INDEX feedback_attempt ON feedback_event(attempt,seq);
  CREATE INDEX feedback_kind ON feedback_event(kind);
  CREATE TRIGGER feedback_no_updates BEFORE UPDATE ON feedback_event BEGIN SELECT RAISE(ABORT,'feedback is immutable'); END;
  CREATE TRIGGER feedback_no_deletes BEFORE DELETE ON feedback_event BEGIN SELECT RAISE(ABORT,'feedback is immutable'); END;
` }] as const;

export type FeedbackOptions = {
  clock: Clock; scope: Sha256Digest; trust: Trust;
  /** Both checkpoints and review proofs live outside the database being queried or restored. */
  checkpoint(): FeedbackHead;
  withdrawal(): { head: ReturnType<typeof ledgerHead>; ledger: LedgerEntry[] };
  review(digest: Sha256Digest): Review | null;
  /** Opaque digest of the reviewer's current controller in the trusted directory. */
  controller(actor: string): Sha256Digest | null;
  /** The host binds this port to the requesting principal, scope, current permission and consent. */
  permits(scope: Sha256Digest, proposal: Proposal, action: 'capture' | 'read' | 'withdraw' | 'candidate', now: string): boolean;
};

type LedgerView = { head: ReturnType<typeof ledgerHead>; ledger: LedgerEntry[] };
type Stored = { event: FeedbackEvent; review: Sha256Digest; digest: Sha256Digest };
type RecordKind<K extends FeedbackEvent['kind']> = Extract<FeedbackEvent, { kind: K }>;
type Label = RecordKind<'quality' | 'outcome'>;
export type FeedbackAttempt = {
  attempt: Sha256Digest; proposal: Proposal; proposalReview: Sha256Digest; qualityReviews: Sha256Digest[];
  qualitySources: Proposal['sources']; quality: Quality | 'disputed'; qualityKnownAt: string | null; outcome: OutcomeLabel | 'disputed'; delayed: boolean;
};

const same = (a: { seq: number; digest: string }, b: { seq: number; digest: string }) => a.seq === b.seq && a.digest === b.digest;
const labelKey = (label: Label) => digestOf([label.kind, label.attempt, label.actor, label.basis, label.status, label.replaces]);
const withSources = (proposal: Proposal, sources: Proposal['sources']): Proposal => {
  const pins = new Map([...proposal.sources, ...sources].map((s) => [digestOf(s), s]));
  return { ...proposal, sources: [...pins.values()] };
};
const stored = (row: Record<string, unknown>): Stored => ({
  event: parseFeedback(JSON.parse(String(row['body']))), review: String(row['review']) as Sha256Digest, digest: String(row['digest']) as Sha256Digest,
});

/** Bounded, metadata-only ledger. Every view is authorized against the current checkpoints, including historical views. */
export class FeedbackStore {
  readonly #db: Database;
  readonly #o: FeedbackOptions;
  constructor(path: string, options: FeedbackOptions) {
    this.#o = { ...options };
    if (!/^sha256:[0-9a-f]{64}$/.test(this.#o.scope)) rejectFeedback('feedback requires an opaque scope digest');
    this.#db = openDatabase(path === ':memory:' ? path : privateFile(path, { create: true }), { clock: options.clock });
    try {
      this.#db.migrate('venture_feedback', migrations);
      this.#db.transaction(() => {
        this.#db.run('INSERT INTO feedback_scope SELECT ? WHERE NOT EXISTS (SELECT 1 FROM feedback_scope)', [this.#o.scope]);
        if (this.#db.get('SELECT scope FROM feedback_scope')?.['scope'] !== this.#o.scope) rejectFeedback('feedback store belongs to another scope');
      });
    } catch (error) { this.#db.close(); throw error; }
  }

  close(): void { this.#db.close(); }

  #ledger() {
    const current = this.#o.withdrawal(), ledger = structuredClone(current.ledger);
    verifyLedger(ledger);
    if (!same(ledgerHead(ledger), current.head)) rejectFeedback('withdrawal ledger is behind its checkpoint');
    return { ledger, head: ledgerHead(ledger) };
  }

  #head(): FeedbackHead {
    const row = this.#db.get('SELECT seq,digest FROM feedback_event ORDER BY seq DESC LIMIT 1');
    return row ? { seq: Number(row['seq']), digest: String(row['digest']) as Sha256Digest } : EMPTY_FEEDBACK;
  }

  #review(record: Stored, writers: string[]): Review | null {
    const proof = this.#o.review(record.review), subject = feedbackSubject(record.event);
    if (!proof || !validateRecord(proof, { project: this.#o.trust.project, kind: 'Review' }).ok
      || proof.digest !== record.review || proof.subject.kind !== 'Artifact' || proof.subject.id !== subject.id || proof.subject.digest !== subject.digest
      || this.#o.controller(proof.actor.id) !== record.event.reviewController || proof.authorId !== record.event.actor || proof.actor.type !== 'human' || proof.verdict !== 'accepted'
      || proof.createdAt < record.event.recordedAt || proof.createdAt > nowUtc(this.#o.clock)
      || !proof.checks.length || proof.checks.some((check) => check.status !== 'passed')
      || writers.includes(proof.actor.id) || !apart(this.#o.trust, proof.actor.id, writers) || !authentic(this.#o.trust, proof)) return null;
    return proof;
  }

  #permitted(p: Proposal, action: 'capture' | 'read' | 'withdraw' | 'candidate', ledger: LedgerEntry[], now: string): boolean {
    const withdrawn = p.sources.some((source) => isRevoked(ledger, { ...source, use: 'retrieval' })
      || (action === 'candidate' && isRevoked(ledger, { ...source, use: 'training' })));
    return (action === 'withdraw' || !withdrawn) && this.#o.permits(this.#o.scope, structuredClone(p), action, now) === true;
  }

  append(value: FeedbackEvent, review: Sha256Digest): FeedbackHead {
    const event = parseFeedback(value), link = feedbackLink(event, review), record: Stored = { event, review, digest: link.digest };
    if (event.scope !== this.#o.scope || !/^sha256:[0-9a-f]{64}$/.test(review)) rejectFeedback('feedback scope or review digest differs');
    return this.#db.transaction(() => {
      const expected = this.#o.checkpoint(), head = this.#head(), current = this.#ledger(), now = nowUtc(this.#o.clock);
      const old = this.#db.get('SELECT digest,seq FROM feedback_event WHERE origin=?', [event.origin]);
      if (old) {
        if (old['digest'] !== link.digest || Number(old['seq']) > expected.seq
          || (Number(old['seq']) === expected.seq && old['digest'] !== expected.digest)) rejectFeedback('feedback origin was replayed with different evidence or authority');
        return link;
      }
      if (event.seq !== head.seq + 1 || event.previous !== head.digest || event.seq > LIMIT || event.seq > expected.seq
        || (event.seq === expected.seq && link.digest !== expected.digest) || event.recordedAt > now) rejectFeedback('feedback order, checkpoint or retention limit refused this event');

      // Leave space for a withdrawal of every open attempt even when the scope reaches capacity.
      if (event.kind !== 'withdrawal') {
        const open = Number(this.#db.get(`SELECT
          (SELECT count(*) FROM feedback_event WHERE kind='proposal')
          - (SELECT count(*) FROM feedback_event WHERE kind='withdrawal') AS n`)?.['n']);
        if (event.seq + open + Number(event.kind === 'proposal') > LIMIT) rejectFeedback('feedback capacity is reserved for withdrawal');
      }
      const history = this.#db.all('SELECT body,review,digest FROM feedback_event WHERE attempt=? ORDER BY seq', [event.attempt]).map(stored);
      if (history.length >= 100 && event.kind !== 'withdrawal') rejectFeedback('feedback attempt has reached its retention limit');
      const first = history[0]?.event;
      if (first?.kind === 'withdrawal' || history.some(({ event }) => event.kind === 'withdrawal')) rejectFeedback('this feedback attempt was withdrawn');
      if (String(this.#db.get('SELECT recorded FROM feedback_event ORDER BY seq DESC LIMIT 1')?.['recorded'] ?? '') > event.recordedAt) rejectFeedback('feedback time moved backwards');
      const p = event.kind === 'proposal' ? event.proposal : first?.kind === 'proposal' ? first.proposal : null;
      if (!p || (event.kind === 'proposal' && first)) return rejectFeedback('feedback has no unique proposal revision');
      const evidence = event.kind === 'quality' || event.kind === 'outcome' ? withSources(p, event.sources) : p;
      if (!this.#permitted(evidence, event.kind === 'withdrawal' ? 'withdraw' : 'capture', current.ledger, now)) rejectFeedback('feedback rights or consent are unavailable');

      const writers = [event.actor, ...(first ? [first.actor] : [])];
      if (event.kind === 'outcome' && event.observedAt !== null && event.observedAt < p.window.startsAt) rejectFeedback('observation precedes its window');
      if (event.kind === 'quality' || event.kind === 'outcome') {
        if (history.some(({ event: prior }) => (prior.kind === 'quality' || prior.kind === 'outcome') && labelKey(prior) === labelKey(event))) rejectFeedback('feedback observation already exists');
        const previous = this.#previous(event, history);
        if (!previous) {
          const reviewers = this.#earlierReviewers(event, history);
          if (!reviewers) return rejectFeedback('previous reviewer is unavailable');
          writers.push(...reviewers);
        }
        if (previous) {
          const earlier = this.#o.review(previous.review);
          if (!earlier || earlier.digest !== previous.review) return rejectFeedback('previous reviewer is unavailable');
          writers.push(previous.event.actor, earlier.actor.id);
        }
      }
      if (!this.#review(record, writers)) rejectFeedback('feedback has no independent current review of the exact event');
      if (!same(expected, this.#o.checkpoint()) || !same(current.head, this.#ledger().head)) rejectFeedback('feedback authority changed during review');
      this.#db.run('INSERT INTO feedback_event VALUES (?,?,?,?,?,?,?,?)',
        [event.seq, link.digest, event.attempt, event.origin, event.kind, review, event.recordedAt, canonicalize(event)]);
      return link;
    });
  }

  #earlierReviewers(event: Label, history: Stored[]): string[] | null {
    const retired = new Set(history.flatMap((r) => (r.event.kind === 'quality' || r.event.kind === 'outcome') && r.event.replaces ? [r.event.replaces] : []));
    const reviewers = [];
    for (const r of history) {
      if (r.event.kind !== event.kind || retired.has(feedbackSubject(r.event).digest)) continue;
      const reviewer = this.#o.review(r.review);
      if (!reviewer || reviewer.digest !== r.review) return null;
      reviewers.push(reviewer.actor.id);
    }
    return reviewers;
  }

  #previous(event: Label, history: Stored[]): Stored | undefined {
    if ((event.reason === 'correction') !== (event.replaces !== null)) return rejectFeedback('a correction must name the exact replaced event');
    if (!event.replaces) return undefined;
    const prior = history.find((r) => feedbackSubject(r.event).digest === event.replaces);
    if (!prior || prior.event.kind !== event.kind || history.some(({ event: newer }) =>
      (newer.kind === 'outcome' || newer.kind === 'quality') && newer.replaces === event.replaces)) return rejectFeedback('correction target is missing or already replaced');
    return prior;
  }

  #view<T>(asOf: string, select: (rows: FeedbackAttempt[], current: LedgerView) => T): T {
    return this.#db.transaction(() => {
      if (feedbackInstant(asOf) > this.#o.clock.nowMs()) rejectFeedback('feedback cutoff is in the future');
      const head = this.#head(), current = this.#ledger();
      if (!same(head, this.#o.checkpoint())) rejectFeedback('feedback store is behind its checkpoint');
      const history = new Map<Sha256Digest, Stored[]>(), now = nowUtc(this.#o.clock);
      let verified = EMPTY_FEEDBACK;
      for (const row of this.#db.rows('SELECT body,review,digest FROM feedback_event ORDER BY seq')) {
        const record = stored(row), { event } = record, link = feedbackLink(event, record.review);
        if (event.seq !== verified.seq + 1 || event.previous !== verified.digest || link.digest !== record.digest
          || event.scope !== this.#o.scope) rejectFeedback('feedback history differs from its checkpoint');
        verified = link;
        const stream = history.get(event.attempt) ?? [];
        stream.push(record);
        history.set(event.attempt, stream);
      }
      if (!same(head, verified)) rejectFeedback('feedback history is incomplete');
      const result = select([...history.values()].flatMap((stream) => this.#visible(stream, asOf, current.ledger, now) ?? []), current);
      if (!same(head, this.#o.checkpoint()) || !same(current.head, this.#ledger().head)) rejectFeedback('feedback authority changed during the read');
      return result;
    });
  }

  #visible(stream: Stored[], asOf: string, ledger: LedgerEntry[], now: string): FeedbackAttempt | null {
    const first = stream[0], e = first?.event;
    if (!first || e?.kind !== 'proposal' || e.recordedAt > asOf || stream.some((r) => r.event.kind === 'withdrawal')
      || !this.#permitted(e.proposal, 'read', ledger, now)) return null;
    const initial = this.#review(first, [e.actor]);
    if (!initial || initial.createdAt > asOf) return null;
    const accepted = new Map<Sha256Digest, { label: Label; review: Sha256Digest; knownAt: string }>(), inactive = new Set<Sha256Digest>();
    for (const record of stream) {
      const label = record.event;
      if ((label.kind !== 'quality' && label.kind !== 'outcome') || label.recordedAt > asOf) continue;
      const earlierLabels = stream.filter((r) => r.event.seq < label.seq), prior = this.#previous(label, earlierLabels);
      const earlier = prior && this.#o.review(prior.review);
      // A replacement with revoked proof keeps the old assertion retired. An unreviewed future replacement is still outside this historical view.
      const proof = this.#o.review(record.review);
      if (proof && proof.createdAt > asOf) continue;
      if (label.replaces) inactive.add(label.replaces);
      if ((prior && !earlier) || !this.#permitted(withSources(e.proposal, label.sources), 'read', ledger, now)) continue;
      const keepers = prior && earlier ? [prior.event.actor, earlier.actor.id] : this.#earlierReviewers(label, earlierLabels);
      if (!keepers) continue;
      const writers = [label.actor, e.actor, ...keepers];
      const reviewed = this.#review(record, writers);
      if (!reviewed || reviewed.createdAt > asOf) continue;
      accepted.set(feedbackSubject(label).digest, { label, review: record.review, knownAt: reviewed.createdAt });
    }
    const active = [...accepted].filter(([key]) => !inactive.has(key)).map(([, value]) => value);
    const quality = active.flatMap(({ label }) => label.kind === 'quality' ? [label.status] : []);
    const outcomes = active.flatMap(({ label }) => label.kind === 'outcome' ? [label] : []);
    const qa = [...new Set(quality.filter((status) => status !== 'proposed' && status !== 'unknown'))];
    const observed = outcomes.filter((label) => ['beneficial', 'neutral', 'adverse'].includes(label.status));
    const oa = [...new Set(observed.map((label) => label.status))];
    const qualityEvidence = active.filter(({ label }) => label.kind === 'quality' && label.status !== 'proposed' && label.status !== 'unknown');
    const qualityReviews = qualityEvidence.map((item) => item.review).sort();
    return {
      attempt: e.attempt, proposal: e.proposal, proposalReview: first.review, qualityReviews,
      qualitySources: withSources(e.proposal, qualityEvidence.flatMap(({ label }) => label.sources)).sources,
      qualityKnownAt: qualityEvidence.map((item) => item.knownAt).sort().at(-1) ?? null,
      quality: qa.length > 1 ? 'disputed' : qa[0] ?? (quality.includes('proposed') ? 'proposed' : 'unknown'),
      outcome: oa.length > 1 ? 'disputed' : oa[0] ?? (outcomes.some((label) => label.status === 'censored') ? 'censored' : asOf < e.proposal.window.endsAt ? 'pending' : 'unknown'),
      delayed: observed.some((label) => label.observedAt !== null && label.observedAt > e.proposal.window.endsAt),
    };
  }

  lookup(attempt: Sha256Digest, asOf: string): FeedbackAttempt | null {
    return this.#view(asOf, (rows) => rows.find((row) => row.attempt === attempt) ?? null);
  }

  metrics(asOf: string, size = 5, splitAt?: string): FeedbackMetrics {
    if (splitAt !== undefined && feedbackInstant(splitAt) > feedbackInstant(asOf)) rejectFeedback('feature comparison cutoff is in the future');
    return this.#view(asOf, (rows) => metrics(rows, size, splitAt));
  }

  candidates(asOf: string, splitAt: string): CandidateManifest {
    return this.#view(asOf, (rows, current) => candidateManifest({
      rows: rows.filter((row) => this.#permitted(withSources(row.proposal, row.qualitySources), 'candidate', current.ledger, nowUtc(this.#o.clock))),
      asOf, splitAt, scope: this.#o.scope, feedback: this.#head(), withdrawals: current.head.digest,
    }));
  }

  exportSet(manifest: CandidateManifest, resolve: (output: Sha256Digest) => CandidateMaterial | null) {
    const fresh = this.candidates(manifest.asOf, manifest.splitAt);
    if (digestOf(fresh) !== digestOf(manifest)) rejectFeedback('learning candidate manifest is no longer current');
    const set = assembleFeedbackSet(fresh, resolve);
    if (digestOf(this.candidates(fresh.asOf, fresh.splitAt)) !== digestOf(fresh)) rejectFeedback('learning candidate permissions changed during export');
    return set;
  }
}
