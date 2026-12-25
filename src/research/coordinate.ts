import { AxalError, canonicalize, digestOf, toUtc, parseUtc, type Clock } from '#shared';
import { ledgerHead, type LedgerEntry } from '../intake/index.ts';
import { ask, type Answer, type AskOptions, type EvidenceStore, type Filter, type Reader as Grant } from '../retrieval/index.ts';
import { refuse } from './error.ts';
import { merge, reportIssues, type Merged, type Report } from './merge.ts';
import { Meter, NONE, plus, type Use } from './meter.ts';
import { deepFreeze, READER_PROFILES, type Assignment, type Plan, type Question } from './plan.ts';

/** Resolves after the time has passed, or rejects at once when the signal aborts. */
export type Timer = Clock & { sleep: (ms: number, signal?: AbortSignal) => Promise<void> };
export type ReaderContext = {
  readonly snapshot: string; readonly assignment: Assignment; readonly attempt: number; readonly signal: AbortSignal; readonly meter: Meter;
  /** Search in the frozen commit, under this reader's own grant. */
  readonly search: (questionId: string) => Promise<Answer>;
  /** Private to one attempt, and gone afterwards. */
  readonly scratch: Map<string, unknown>;
};
export type ReaderFn = (x: ReaderContext) => Promise<Report>;
export type Outcome = { reader: string; status: 'reported' | 'timed_out' | 'failed' | 'exhausted' | 'cancelled'; code: string | null; attempts: number; spent: Use; unresolved: number; wallMs: number };
export type ResearchResult = Merged & { status: 'complete' | 'partial' | 'stale' | 'none'; snapshot: string; outcomes: Outcome[]; spent: Use; wallMs: number };
export type RunOptions = {
  plan: Plan; store: EvidenceStore; timer: Timer; reader: ReaderFn;
  grant: Omit<Grant, 'lanes' | 'paths'>; ledger: () => LedgerEntry[];
  /** The commit the task is about now. If it has moved on, the answer describes old code. */
  currentCommit: () => string;
  /** Stops the other reader when what has been reported is enough. */
  enough?: (reports: { reader: string; report: Report }[]) => boolean;
  signal?: AbortSignal; search?: typeof ask;
  /** The result carries only a code. The cause of an unexpected failure comes here, for the operator. */
  onError?: (reader: string, error: unknown) => void;
};

/** Runs the readers side by side, stops them on time and within budget, and merges what they can prove. */
export async function runResearch(o: RunOptions): Promise<ResearchResult> {
  const { plan, timer } = o, began = timer.nowMs(), until = Math.min(began + plan.total.maxWallMs, parseUtc(plan.deadline), parseUtc(plan.authorizedUntil));
  if (began >= parseUtc(plan.authorizedUntil)) refuse('NOT_AUTHORIZED', 'the decision that allowed this reading has ended');
  const snapshot = digestOf({ commit: plan.commit, plan: plan.id, generation: o.store.generation, revocations: ledgerHead(o.ledger()).digest });
  const parent = new AbortController(), reports: { reader: string; report: Report }[] = [];
  const generation = o.store.generation, stop = () => parent.abort();
  if (o.signal?.aborted) stop(); else o.signal?.addEventListener('abort', stop, { once: true });
  const lanes = (a: Assignment) => [...new Set(a.questions.flatMap((q) => READER_PROFILES[q.facet].lanes))];
  const now = () => toUtc(timer.nowMs());

  const one = async (a: Assignment): Promise<Outcome> => {
    const meter = new Meter(a.slice), start = timer.nowMs();
    const grant: Grant = { ...o.grant, lanes: lanes(a), paths: [...a.paths] };
    let attempts = 0;
    const end = (status: Outcome['status'], code: string | null): Outcome => { meter.close(); return { reader: a.reader, status, code, attempts, spent: meter.spent, unresolved: meter.unresolved, wallMs: timer.nowMs() - start }; };
    for (;;) {
      if (parent.signal.aborted) return end('cancelled', 'CANCELLED');
      const left = until - timer.nowMs();
      if (left <= 0) return end('timed_out', 'READER_TIMEOUT');
      attempts++;
      const own = new AbortController(), alarm = new AbortController(), relay = () => own.abort();
      parent.signal.addEventListener('abort', relay, { once: true });
      let live = true;
      const search = async (id: string): Promise<Answer> => {
        if (!live) refuse('READER_CLOSED', 'this attempt is over');
        if (o.store.generation !== generation) refuse('STALE_SNAPSHOT', 'the index changed while the readers were working');
        const q = a.questions.find((x) => x.id === id) ?? refuse('PLAN_INVALID', 'the question belongs to another reader');
        const options: AskOptions = { store: o.store, reader: { ...grant, lanes: [...READER_PROFILES[q.facet].lanes] }, commit: plan.commit, now, ledger: o.ledger, useCache: false };
        return (o.search ?? ask)(q.text, options);
      };
      try {
        const work = o.reader(Object.freeze({ snapshot, assignment: a, attempt: attempts, signal: own.signal, meter, search, scratch: new Map() }));
        work.catch(() => { /* A reader that fails after it was stopped has nobody waiting for it. */ });
        const raw = await Promise.race([
          work,
          timer.sleep(left, alarm.signal).then(() => refuse('READER_TIMEOUT', 'the reader ran out of time')),
          new Promise<never>((_, no) => { if (parent.signal.aborted) no(new AxalError('CANCELLED', 'the work is no longer needed')); parent.signal.addEventListener('abort', () => no(new AxalError('CANCELLED', 'the work is no longer needed')), { once: true }); }),
        ]);
        // A reader that never pauses also holds up the alarm, so the clock is read again.
        if (timer.nowMs() > until) refuse('READER_TIMEOUT', 'the reader ran out of time');
        if (meter.over) refuse('BUDGET_EXHAUSTED', 'a step used more than it held');
        // A copy, so that a reader which keeps running cannot change what it handed in.
        let report: Report;
        try { report = JSON.parse(canonicalize(raw)) as Report; } catch { return end('failed', 'REPORT_INVALID'); }
        if (reportIssues(report).length) return end('failed', 'REPORT_INVALID');
        if (report.snapshot !== snapshot) return end('failed', 'STALE_SNAPSHOT');
        reports.push({ reader: a.reader, report: deepFreeze(report) });
        const done = end('reported', null);
        // If the caller's own check fails, the other reader simply goes on.
        try { if (o.enough?.([...reports])) stop(); } catch (e) { o.onError?.(a.reader, e); }
        return done;
      } catch (e) {
        const code = e instanceof AxalError ? e.code : 'READER_FAILED';
        if (code === 'READER_TIMEOUT') return end('timed_out', code);
        if (code === 'CANCELLED') return end('cancelled', code);
        if (code === 'BUDGET_EXHAUSTED') return end('exhausted', code);
        o.onError?.(a.reader, e);
        if (!(e instanceof AxalError && e.retryable) || attempts >= plan.total.maxAttempts) return end('failed', code);
      } finally { live = false; own.abort(); alarm.abort(); parent.signal.removeEventListener('abort', relay); }
    }
  };
  const outcomes = await Promise.all(plan.assignments.map(one));
  o.signal?.removeEventListener('abort', stop);

  const spent = outcomes.map((x) => x.spent).reduce(plus, NONE), wallMs = timer.nowMs() - began;
  let moved = true;
  try { moved = o.currentCommit() !== plan.commit || o.store.generation !== generation; } catch { /* A commit that cannot be read may have moved. */ }
  let ledger: LedgerEntry[] | null = null;
  try { ledger = o.ledger(); o.store.assertCurrent(ledger); } catch { ledger = null; }
  // A citation is checked under what its own question allowed, not under what any reader could see.
  const filter = (q: Question): Filter => ({ reader: { ...o.grant, lanes: [...READER_PROFILES[q.facet].lanes], paths: [...(plan.assignments[0]?.paths ?? [])] }, now: now(), ledger: ledger!, commit: plan.commit });
  // Old code, or rights that cannot be checked, leave nothing that may be passed on.
  const merged = merge(plan, moved || !ledger ? [] : reports, (id, q) => (ledger ? o.store.recheck(id, filter(q)) : null));
  const status = moved ? 'stale' : !merged.findings.length ? 'none' : merged.unanswered.length || outcomes.some((x) => x.status !== 'reported') ? 'partial' : 'complete';
  return deepFreeze({ ...merged, status, snapshot, outcomes, spent, wallMs });
}
