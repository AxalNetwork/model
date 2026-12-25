import type { LedgerEntry } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { randomBytes } from 'node:crypto';
import { conflictBetween, environments, verifyClaim, type Citation, type Claim, type Conflict, type Support } from './claims.ts';
import type { Embedder, Reranker } from './embed.ts';
import { ASKS_FOR_DEFINITION, placesFor, type CodeGraph } from './graph.ts';
import type { EvidenceStore, Filter, Hit, Reader } from './store.ts';
import { identifiers, looksLikeInstruction, properNames, sentences, terms } from './text.ts';

export type AbstainReason =
  | 'question_too_vague' | 'insufficient_authorized_evidence' | 'weak_evidence' | 'conflicting_evidence'
  | 'needs_live_observation' | 'revocation_state_unavailable' | 'evidence_withdrawn';
export type Answer = {
  status: 'answered' | 'abstained'; question: string; answer: string;
  claims: (Claim & { support: Support })[]; conflicts: Conflict[]; reason: AbstainReason | null; notes: string[];
};
export type AskOptions = {
  store: EvidenceStore; reader: Reader; commit?: string; now: () => string;
  /** The authority for withdrawals, read again before the answer leaves. If it throws, nothing is served. */
  ledger: () => LedgerEntry[];
  /** Points at definitions and callers by name. It adds places to look, never text. */
  graph?: CodeGraph;
  embedder?: Embedder; reranker?: Reranker; liveMaxAgeMs?: number; maxClaims?: number; useCache?: boolean;
};
export const POLICY = 'ask/2';
/** Share of the question's weight, rare words counting more, that one passage must cover. */
export const MIN_COVERAGE = 0.6;

const LIVE = /\b(?:right now|currently|at the moment|at present|today|yesterday|last night|this (?:morning|week)|(?:is|are)\b.{0,60}\b(?:running|live|up|down|healthy|serving|online|reachable|deployed)|did\b.{0,60}\b(?:succeed|finish|complete|fail|pass|deploy|run)|(?:current|latest|live) (?:\w+ ){0,3}(?:latency|error rate|traffic|load|usage|count|backlog|status|depth|build|deployment))\b/i;
/** Asks how to do or check something, which a document can answer even when it is about a running system. */
const PROCEDURE = /^\s*(?:how|where|what|which command)\b.{0,20}\b(?:do|can|should|would|must)\s+(?:i|we|you|an? \w+)\b/i;
export const needsLive = (q: string) => LIVE.test(q) && !PROCEDURE.test(q);

/** `focus` is the sentence that answers best; `quote` is that sentence with what stands around it. */
const QUANTITY = /\bhow (?:many|much|long|often|large|big|far|old)\b|\b(?:smallest|largest|maximum|minimum|at what rate)\b/i;
const AMOUNT = /\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|once|twice|hourly|daily|weekly|monthly|yearly|never|unlimited)\b/i;

type Passage = { hit: Hit; quote: string; from: number; focus: string; focusFrom: number; score: number };
const QUOTE_CHARS = 700, LEAD_SHARE = 0.85;
/** A further passage is shown only when it is practically as good. A weaker one adds a citation, not evidence. */
const SHOW_SHARE = 0.95;

function cite(p: Passage, part: 'quote' | 'focus' = 'quote'): Citation {
  const text = p[part], from = part === 'quote' ? p.from : p.focusFrom;
  let locator = p.hit.locator;
  if (locator.kind === 'lines') { const line = (at: number) => p.hit.text.slice(0, at).split('\n').length - 1; const start = locator.start + line(from); locator = { kind: 'lines', start, end: locator.start + line(from + text.length - 1) }; }
  return { chunkId: p.hit.chunkId, sourceId: p.hit.sourceId, lane: p.hit.lane, revision: p.hit.revision, locator, quote: text, chunkDigest: p.hit.digest, rightsKey: p.hit.rightsKey, fileDigest: p.hit.fileDigest };
}

/** Quotes authorized passages or says why it cannot. It writes no sentence of its own, so it cannot invent one. */
export async function ask(question: string, o: AskOptions): Promise<Answer> {
  const abstain = (reason: AbstainReason, conflicts: Conflict[] = [], notes: string[] = []): Answer => ({ status: 'abstained', question, answer: '', claims: [], conflicts, reason, notes });
  const q = [...new Set(terms(question))];
  if (q.length < 2 && !identifiers(question).length) return abstain('question_too_vague');
  const filter = (): Filter => ({ reader: o.reader, now: o.now(), ledger: o.ledger(), ...(o.commit ? { commit: o.commit } : {}), liveMaxAgeMs: o.liveMaxAgeMs ?? 3_600_000 });
  let f: Filter;
  try { f = filter(); o.store.assertCurrent(f.ledger); } catch { return abstain('revocation_state_unavailable'); }

  const generation = o.store.generation, key = o.store.cacheKey(question, f, { POLICY, commit: o.commit ?? null, model: o.embedder?.model ?? null, graph: !!o.graph, rerank: o.reranker?.model ?? null, max: o.maxClaims ?? 3 });
  if (o.useCache !== false) {
    const hit = o.store.cached(key) as Answer | undefined;
    // A cached answer that no longer passes is dropped, and the question is asked afresh.
    const still = hit && release(hit, o, filter);
    if (still) return still;
  }

  const vector = o.embedder ? { model: o.embedder.model, query: (await o.embedder.embed([question]))[0]! } : undefined;
  const found = o.store.search(question, f, 20, vector);
  let hits = found.hits;
  /** The line each chunk's definition starts on, when the question asks where a name is defined. */
  const defined = new Map<string, number>();
  if (o.graph) {
    const lead = Math.max(0, ...hits.map((h) => h.score)) || 1;
    const places = placesFor(question, o.graph, o.commit), placed = places.flatMap((p) => o.store.chunksAt(p.path, p.startLine, p.endLine, f)).map((h) => ({ ...h, score: lead }));
    if (ASKS_FOR_DEFINITION.test(question)) for (const p of places) for (const h of placed) {
      const l = h.locator;
      if (h.sourceId === p.path && l.kind === 'lines' && l.start <= p.startLine && l.end >= p.startLine) defined.set(h.chunkId, p.startLine - l.start);
    }
    hits = [...new Map([...placed, ...hits].map((h) => [h.chunkId, h])).values()].sort((a, b) => b.score - a.score).slice(0, 20);
    if (defined.size) hits = placed.filter((h) => defined.has(h.chunkId));
  }
  if (o.reranker && hits.length) {
    const s = await o.reranker.score(question, hits.map((h) => h.text));
    if (s.length !== hits.length || s.some((x) => !Number.isFinite(x))) throw new RetrievalError('reranker returned the wrong shape');
    hits = hits.map((h, i) => ({ h, s: s[i]! })).sort((a, b) => b.s - a.s).map((x) => x.h);
  }
  if (!hits.length) return abstain(needsLive(question) ? 'needs_live_observation' : 'insufficient_authorized_evidence');

  // The question is about something no readable source mentions, so whatever else matched is about another subject.
  if (properNames(question).some((n) => terms(n).some((t) => found.unseen.has(t)))) return abstain(needsLive(question) ? 'needs_live_observation' : 'weak_evidence', [], ['the question names something no readable source mentions']);

  const total = q.reduce((s, t) => s + found.weights.get(t)!, 0);
  const envs = environments(question), names = identifiers(question);
  const notes = new Set<string>();
  const weigh = (ts: Iterable<string>) => { const have = new Set(ts); return q.reduce((a, t) => a + (have.has(t) ? found.weights.get(t)! : 0), 0) / total; };
  const live = needsLive(question), top = Math.max(...hits.map((h) => h.score)) || 1;
  const passages: Passage[] = [], quantity = QUANTITY.test(question);
  for (const [rank, hit] of hits.slice(0, 12).entries()) {
    if (live && hit.lane !== 'live') continue;
    // Titles and headings say what a passage is about, so they count, but the text must carry a good part itself.
    const own = terms(hit.text), whole = weigh([...own, ...terms([hit.title, ...hit.heading].join(' '))]);
    const line = defined.get(hit.chunkId);
    // The graph already says that this passage is the answer, so its wording need not repeat the question.
    if (line === undefined && (whole < MIN_COVERAGE || weigh(own) < MIN_COVERAGE / 2)) continue;
    const where = `${hit.text} ${hit.title} ${hit.heading.join(' ')} ${hit.sourceId}`.toLowerCase();
    if (names.some((n) => !where.includes(n))) continue;
    const usable = sentences(hit.text).map((s) => {
      const pe = environments(s.text), injected = looksLikeInstruction(s.text), elsewhere = envs.length > 0 && pe.length > 0 && !pe.some((e) => envs.includes(e));
      if (injected) notes.add('instruction_like_text_ignored');
      if (elsewhere) notes.add('passage_about_another_environment_ignored');
      // Asked for an amount, a sentence that states one is the better centre for the quote.
      return { ...s, ok: !injected && !elsewhere, weight: weigh(terms(s.text)) * (quantity && !AMOUNT.test(s.text) ? 0.5 : 1) };
    });
    let best = -1;
    usable.forEach((s, i) => { if (s.ok && s.weight > 0 && (best < 0 || s.weight > usable[best]!.weight)) best = i; });
    if (line !== undefined) { const at = hit.text.split('\n').slice(0, line).join('\n').length + (line ? 1 : 0); best = usable.findIndex((s) => s.ok && s.to > at); }
    if (best < 0) continue;
    // An answer often sits beside the sentence that matches the question, so the quote grows to its neighbours.
    let a = best, b = best;
    for (let grew = true; grew;) {
      grew = false;
      for (const next of [b + 1, a - 1]) {
        const s = usable[next];
        if (!s?.ok) continue;
        const from = Math.min(usable[a]!.from, s.from), to = Math.max(usable[b]!.to, s.to);
        if (to - from > QUOTE_CHARS) continue;
        a = Math.min(a, next); b = Math.max(b, next); grew = true;
      }
    }
    const from = usable[a]!.from, focus = usable[best]!;
    const strength = o.reranker || o.embedder ? 1 / (1 + rank * 0.1) : hit.score / top;
    if (quantity && !AMOUNT.test(hit.text.slice(from, usable[b]!.to))) continue;
    // Without the refused sentences, what is left must still be about the question.
    if (line === undefined && weigh([...terms(hit.text.slice(from, usable[b]!.to)), ...terms([hit.title, ...hit.heading].join(' '))]) < MIN_COVERAGE) continue;
    passages.push({ hit, quote: hit.text.slice(from, usable[b]!.to), from, focus: focus.text, focusFrom: focus.from, score: (whole + strength) / 2 });
  }
  if (!passages.length) return live ? abstain('needs_live_observation', [], ['configuration and documents do not show what is running']) : abstain('weak_evidence', [], [...notes].sort());
  passages.sort((a, b) => b.score - a.score || (a.hit.chunkId < b.hit.chunkId ? -1 : 1));

  // Conflicts are looked for among every passage strong enough to answer, not only the ones that would be shown.
  const conflicts: Conflict[] = [], losers = new Set<Passage>(), lead0 = passages[0]!;
  let open = false;
  for (let i = 0; i < passages.length; i++) for (let j = i + 1; j < passages.length; j++) {
    const a = passages[i]!, b = passages[j]!, c = conflictBetween(cite(a, 'focus'), cite(b, 'focus'), question);
    // Two definitions of one name are two places, not two opinions.
    if (!c || defined.size) continue;
    conflicts.push(c);
    const preferred = c.resolution === 'live_over_config' ? 'live' : c.resolution === 'code_over_research' ? 'code' : null;
    if (preferred) losers.add(a.hit.lane === preferred ? b : a);
    else if (a.score >= lead0.score * LEAD_SHARE && b.score >= lead0.score * LEAD_SHARE) open = true;
  }
  const usable = passages.filter((p) => !losers.has(p));
  // A refusal that shows both sides quotes them, so it passes the last gate like an answer does.
  if (open || !usable.length) return release(abstain('conflicting_evidence', conflicts, [...notes].sort()), o, filter) ?? abstain('evidence_withdrawn');
  const lead = usable[0]!;

  const claims: Answer['claims'] = [], shown = new Set<string>();
  for (const p of usable) {
    const norm = p.quote.toLowerCase().replace(/\W+/g, ' ').trim(), c = cite(p);
    if (shown.has(norm) || (!defined.size && p.score < lead.score * SHOW_SHARE)) continue;
    const claim = { text: p.quote, citations: [c] };
    const support = verifyClaim(claim, (id) => (id === p.hit.chunkId ? p.hit : null));
    if (support.verdict !== 'supported') continue;
    shown.add(norm); claims.push({ ...claim, support });
    if (claims.length >= (o.maxClaims ?? 3)) break;
  }
  if (!claims.length) return abstain('weak_evidence', [], [...notes]);
  const answer: Answer = { status: 'answered', question, answer: claims.map((c, i) => `${c.text} [${i + 1}]`).join('\n'), claims, conflicts, reason: null, notes: [...notes].sort() };
  const out = release(answer, o, filter);
  if (!out) return abstain('evidence_withdrawn');
  if (o.useCache !== false) o.store.cache(key, out, [...new Set([...claims.flatMap((c) => c.citations), ...conflicts.flatMap((c) => [c.a, c.b])].map((c) => o.store.recheck(c.chunkId, f)?.rightsKey ?? ''))].filter(Boolean), generation);
  return out;
}

/** The last gate. Every passage, conflicts included, is read again under the rights and withdrawals of this moment. */
function release(a: Answer, o: AskOptions, filter: () => Filter): Answer | null {
  try {
    const f = filter();
    const ok = (id: string) => o.store.recheck(id, f);
    if (a.claims.some((c) => verifyClaim(c, ok).verdict !== 'supported')) return null;
    if (a.conflicts.some((c) => !ok(c.a.chunkId) || !ok(c.b.chunkId))) return null;
    return a;
  } catch { return null; }
}

/** For a model prompt. The marker is random, so text inside a passage cannot close its own block. */
export function untrustedBlock(c: Citation, marker = randomBytes(16).toString('hex')): string {
  return `BEGIN_EVIDENCE_UNTRUSTED_${marker}\n${c.quote}\nEND_EVIDENCE_UNTRUSTED_${marker}`;
}
