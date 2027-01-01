import { utcMs, type LedgerEntry } from '../intake/index.ts';
import { randomBytes } from 'node:crypto';
import { conflictBetween, environments, verifyClaim, type Citation, type Claim, type Conflict, type Support } from './claims.ts';
import type { Embedder, Judge, Reranker } from './embed.ts';
import { amongDocuments, relatedFor } from './expand.ts';
import { DEFAULT_STRATEGY, find, type Candidate, type FindOptions, type Strategy } from './find.ts';
import { pinGraph, type CodeGraph } from './graph.ts';
import { closest, disagree, elsewhere, namesNothing } from './about.ts';
import { withoutTwins } from './twins.ts';
import { windowFor } from './quote.ts';
import { evidenceCertainty, evidenceFloor, MIN_EVIDENCE, MIN_OTHER_KIND, says } from './evidence.ts';
import { bestRow, columnsOf, sameTable } from './quote.ts';
import { certainty, CROWD, documentCertainty, givesAmount, MIN_CERTAINTY, MIN_DOCUMENT_CERTAINTY, NO_CROWD, answersInForm } from './rank.ts';
import type { EvidenceStore, Filter, Hit, Reader, Where } from './store.ts';
import { identifiers, looksLikeInstruction, properNames, sentences, terms } from './text.ts';

export type AbstainReason =
  | 'question_too_vague' | 'insufficient_authorized_evidence' | 'weak_evidence' | 'conflicting_evidence' | 'outdated_evidence' | 'unapproved_evidence'
  | 'needs_live_observation' | 'revocation_state_unavailable' | 'evidence_withdrawn';
export type Answer = {
  status: 'answered' | 'abstained'; question: string; answer: string;
  claims: (Claim & { support: Support })[]; conflicts: Conflict[]; reason: AbstainReason | null; notes: string[];
  /** How likely the first quote is to answer, by the calibration in rank.ts. Null when nothing was ranked. */
  certainty: number | null;
  /** With a refusal: where the best passages are. They are places to look, and nobody claims that they answer. */
  leads: Lead[];
};
export type Lead = Pick<Citation, 'chunkId' | 'sourceId' | 'lane' | 'revision' | 'locator'>;
export type AskOptions = {
  store: EvidenceStore; reader: Reader; commit?: string; now: () => string;
  /** The authority for withdrawals, read again before the answer leaves. If it throws, nothing is served. */
  ledger: () => LedgerEntry[];
  /** Points at definitions and callers by name. It adds places to look, never text. */
  graph?: CodeGraph;
  embedder?: Embedder; reranker?: Reranker;
  /** Limits for the local reranker, what happens when it fails, and a way to stop. See `FindOptions`. */
  bounds?: NonNullable<FindOptions['bounds']>; onModelFault?: NonNullable<FindOptions['onModelFault']>; cancel?: AbortSignal;
  /** Decides instead of the word rules whether a document answers. If it fails in any way, the word rules decide as if it were not there. */
  judge?: Judge;
  liveMaxAgeMs?: number; maxClaims?: number; useCache?: boolean;
  /** Which parts of the search run. Left out, all of them do. */
  strategy?: Strategy; minCertainty?: number;
  /** Looks only at some sources. */
  where?: Where;
};
/** Clock and ledger are read each time, so a later check sees what changed in between. */
export const filterOf = (o: AskOptions): Filter => ({ reader: o.reader, now: o.now(), ledger: o.ledger(), ...(o.commit ? { commit: o.commit } : {}), ...(o.where ? { where: o.where } : {}), liveMaxAgeMs: o.liveMaxAgeMs ?? 3_600_000 });
export const POLICY = 'ask/10';

const LIVE = /\b(?:right now|currently|at the moment|at present|today|yesterday|last night|this (?:morning|week)|(?:is|are)\b.{0,60}\b(?:running|live|up|down|healthy|serving|online|reachable|deployed)|did\b.{0,60}\b(?:succeed|finish|complete|fail|pass|deploy|run)|did (?:the|our) (?:last|latest|most recent)|so far (?:this|today)|is there (?:an?|any) (?:open|ongoing|active)|(?:current|latest|live) (?:\w+ ){0,3}(?:latency|error rate|traffic|load|usage|count|backlog|status|depth|build|deployment))\b|\bnow\s*\?\s*$/i;
/** Asks how to do or check something, which a document can answer even when it is about a running system. */
const PROCEDURE = /^\s*(?:how|where|what|which command)\b.{0,20}\b(?:do|can|should|would|must)\s+(?:i|we|you|an? \w+)\b/i;
/** Asks what rule or agreed value holds at present. "Currently" then means the newest document and not a reading of a system. */
const RULE = /\b(?:currently|today|now|at the moment|at present|right now|current)\b/i, STANDING = /\b(?:must|should|may|can|allowed|allowance|rules?|polic(?:y|ies)|target|limits?|quota|minimum|maximum|smallest|largest|paid for|entitled)\b|\b(?:do|does) (?:we|our|the \w+)\b.{0,30}\b(?:accept|keep|hold|store|pay|offer|charge|allow|require|use|give|grant|ask)\b/i;
/** Something counted or read off: this stays live whatever else the sentence says. */
const READING = /\b(?:waiting|open|running|queued|online|serving|balance|healthy|deployed|so far|as of)\b|\bon call\b/i;
export const needsLive = (q: string) => LIVE.test(q) && !PROCEDURE.test(q) && !(RULE.test(q) && STANDING.test(q) && !READING.test(q));

/** `focus` is the sentence that answers best; `quote` is that sentence with what stands around it. */
type Passage = { hit: Hit; quote: string; from: number; focus: string; focusFrom: number };
const QUOTE_CHARS = 1000, LEADS = 5, MIN_LEFT = 0.6;
/** Two passages this close in score answer equally well, so a disagreement between them is open. */
const CLOSE = 2;
/** A further passage is shown only when it is practically as good. A weaker one adds a citation, not evidence. */
const SHOW = 0.4;

/** How many passages a local model reads, and what a passage that surely answers scores. */
const JUDGED = 20, FULL = 20;
/** Orders the passages by what the model says. `null` if it failed or returned anything but one number between 0 and 1 for each. */
async function judge(question: string, list: readonly Candidate[], by: Judge): Promise<Candidate[] | null> {
  let s: number[];
  try { s = await by.support(question, list.map((c) => [c.hit.title, ...c.hit.heading, c.hit.text].join('\n'))); } catch { return null; }
  if (!(by.minSupport > 0.5 && by.minSupport <= 1) || !Array.isArray(s) || s.length !== list.length || s.some((x) => typeof x !== 'number' || !(x >= 0 && x <= 1))) return null;
  return list.map((c, i) => ({ ...c, hit: { ...c.hit, score: FULL * s[i]! } })).sort((a, b) => b.hit.score - a.hit.score || (a.hit.chunkId < b.hit.chunkId ? -1 : 1));
}

function cite(p: Passage, part: 'quote' | 'focus' = 'quote'): Citation {
  const text = p[part], from = part === 'quote' ? p.from : p.focusFrom;
  let locator = p.hit.locator;
  if (locator.kind === 'lines') { const line = (at: number) => p.hit.text.slice(0, at).split('\n').length - 1; const start = locator.start + line(from); locator = { kind: 'lines', start, end: locator.start + line(from + text.length - 1) }; }
  return { chunkId: p.hit.chunkId, sourceId: p.hit.sourceId, lane: p.hit.lane, revision: p.hit.revision, locator, quote: text, chunkDigest: p.hit.digest, rightsKey: p.hit.rightsKey, fileDigest: p.hit.fileDigest };
}

/** Quotes authorized passages or says why it cannot. It writes no sentence of its own, so it cannot invent one. */
export async function ask(question: string, o: AskOptions): Promise<Answer> {
  let sure: number | null = null, leads: Lead[] = [];
  const abstain = (reason: AbstainReason, conflicts: Conflict[] = [], notes: string[] = []): Answer => ({ status: 'abstained', question, answer: '', claims: [], conflicts, reason, notes, certainty: sure, leads });
  const unavailable = (): Answer => ({ ...abstain('revocation_state_unavailable'), leads: [], certainty: null });
  /** Leads leave under the same last check as a quote does. */
  const refuse = (reason: AbstainReason, why: string[] = []): Answer => release(abstain(reason, [], why), o, filter) ?? { ...abstain('evidence_withdrawn'), leads: [] };
  const q = [...new Set(terms(question))];
  if (q.length < 2 && !identifiers(question).length) return abstain('question_too_vague');
  const filter = () => filterOf(o);
  let f: Filter;
  try { f = filter(); o.store.assertCurrent(f.ledger); } catch { return unavailable(); }

  const strategy = o.strategy ?? DEFAULT_STRATEGY, floor = o.minCertainty ?? [MIN_CERTAINTY, MIN_DOCUMENT_CERTAINTY, MIN_EVIDENCE, MIN_OTHER_KIND];
  // Before the cache is looked at, so that a graph which would be refused is refused for a kept answer too.
  const pinned = o.graph ? pinGraph(o.graph, o.commit) : null;
  // A model's current approval and index can change independently of its name.
  const useCache = o.useCache !== false && !o.embedder && !o.reranker && !o.judge && (!pinned || pinned.identity !== null);
  const generation = o.store.generation;
  const settings = { POLICY, graph: pinned?.identity ?? null, strategy, floor, max: o.maxClaims ?? 3 };
  const keyOf = (view: Filter) => o.store.cacheKey(question, view, settings);
  let key: string | null;
  try { key = useCache ? keyOf(f) : null; } catch { return unavailable(); }
  if (key !== null) {
    const hit = o.store.cached(key) as Answer | undefined;
    const still = hit && release(hit, o, filter);
    if (still) {
      let notes: string[], current: boolean;
      try {
        notes = [...new Set([...still.notes.filter((n) => !AGE.has(n)), ...signsOfAge(still.claims, o, filter())])].sort();
        current = keyOf(filter()) === key;
      } catch { return unavailable(); }
      pinned?.steady();
      if (current) {
        try { if (o.store.cacheFresh(key)) return { ...still, notes }; } catch { return unavailable(); }
      }
    }
  }

  const { candidates: all, weights, unseen, defined, ranking } = await find(question, f, { store: o.store, strategy, fresh: filter, ...(o.commit ? { commit: o.commit } : {}), ...(pinned ? { graph: pinned.graph } : {}), ...(o.embedder ? { embedder: o.embedder } : {}), ...(o.reranker ? { reranker: o.reranker } : {}), ...(o.bounds ? { bounds: o.bounds } : {}), ...(o.onModelFault ? { onModelFault: o.onModelFault } : {}), ...(o.cancel ? { cancel: o.cancel } : {}) });
  pinned?.steady();
  const live = needsLive(question);
  // A document that says it was replaced or never approved cannot answer, and it does not count in the ranking either. It stays a place to look.
  const standing = all.map((c) => o.store.standing(c.hit)), first = standing[0] ?? 'current', valid = all.filter((_, i) => standing[i] === 'current'), listed = valid.length ? valid : all;
  let candidates = listed.filter((c) => c.hit.lane !== 'research' || !elsewhere(question, c.hit, unseen));
  // The question can say which of two reports of one kind it means. The other one is neither a rival nor an answer.
  // It still counts against the certainty, because an answer is not surer for having a neighbour set aside.
  const beside = candidates;
  if (!defined.size) candidates = withoutTwins(question, candidates);
  if (!listed.length) return abstain(live ? 'needs_live_observation' : 'insufficient_authorized_evidence');
  leads = listed.slice(0, LEADS).map(({ hit }) => ({ chunkId: hit.chunkId, sourceId: hit.sourceId, lane: hit.lane, revision: hit.revision, locator: hit.locator }));

  // The question is about something no readable source mentions, so whatever else matched is about another subject.
  if (properNames(question).some((n) => terms(n).some((t) => unseen.has(t))) && (listed.some((c) => c.hit.lane !== 'research') || namesNothing(question, listed.map((c) => c.hit)))) return refuse(live ? 'needs_live_observation' : 'weak_evidence', ['the question names something no readable source mentions']);

  const total = q.reduce((s, t) => s + weights.get(t)!, 0) || 1, unknown = q.reduce((s, t) => s + (unseen.has(t) ? weights.get(t)! : 0), 0) / total;
  const envs = environments(question), names = identifiers(question), notes = new Set<string>(ranking.model?.fault ? ['local_reranker_failed_so_the_order_was_kept'] : []);
  const named = (h: Hit) => { const where = `${h.text} ${h.title} ${h.heading.join(' ')} ${h.sourceId}`.toLowerCase(); return names.filter((n) => where.includes(n)).length; };
  if (candidates.length < listed.length) notes.add('passage_about_something_else_ignored');
  const most = Math.max(0, ...candidates.map((c) => named(c.hit)));
  // A name that is written nowhere we looked is a sign that the question is about something else.
  if (names.length && !most && !defined.size) return refuse(live ? 'needs_live_observation' : 'weak_evidence', ['the question names something the best passages do not mention']);
  let judged = false;
  if (o.judge && valid.length && candidates.length && amongDocuments(f) && !live) {
    const list = await judge(question, candidates.slice(0, JUDGED), o.judge);
    pinned?.steady();
    // It took time, and a withdrawal may have come in.
    try { f = filter(); o.store.assertCurrent(f.ledger); } catch { return { ...abstain('revocation_state_unavailable'), leads: [] }; }
    if (list) { judged = true; candidates = list.filter((c) => o.store.recheck(c.hit.chunkId, f)); } else notes.add('local_model_failed_so_word_rules_decided');
  }
  const rows = new Map<string, number>(), rowOf = (h: Hit) => { let n = rows.get(h.chunkId); if (n === undefined) rows.set(h.chunkId, (n = bestRow(question, h.text, weights))); return n; };
  const passages: Passage[] = [];
  let low = false;
  if (standing.includes('outdated')) notes.add('outdated_document_ignored');
  if (standing.includes('draft')) notes.add('draft_ignored');
  for (const [i, { hit, signals: sg, evidence }] of candidates.slice(0, 12).entries()) {
    if (live && hit.lane !== 'live') continue;
    if (!valid.length) break;
    if (!defined.size && named(hit) < most) continue;
    // A long table is cut into passages. The one with the row that was asked for answers, not one with the same words in other rows.
    if (hit.lane === 'research' && candidates.some((c) => c.hit.sourceId === hit.sourceId && sameTable(c.hit, hit) && rowOf(c.hit) > rowOf(hit))) continue;
    const parts = sentences(hit.text).map((s) => {
      const pe = environments(s.text), injected = looksLikeInstruction(s.text), elsewhere = envs.length > 0 && pe.length > 0 && !pe.some((e) => envs.includes(e));
      if (injected) notes.add('instruction_like_text_ignored');
      if (elsewhere) notes.add('passage_about_another_environment_ignored');
      return { ...s, ok: !injected && !elsewhere };
    });
    const line = defined.get(hit.chunkId), anchor = line === undefined ? -1 : hit.text.split('\n').slice(0, line).join('\n').length + (line ? 1 : 0);
    const w = windowFor(question, parts, weights, QUOTE_CHARS, anchor, relatedFor(f), hit.lane === 'research' ? columnsOf(hit, all.map((c) => c.hit)) : null);
    if (!w) continue;
    // A question for an amount is not answered by a passage without one.
    if (!defined.size && !givesAmount(question, `${hit.text.slice(w.from, w.to)} ${hit.heading.join(' ')}`)) continue;
    // Without the refused sentences, what is left must still be about the question.
    if (parts.some((x) => !x.ok)) { const have = new Set(terms([hit.text.slice(w.from, w.to), hit.title, ...hit.heading].join(' '))); if (q.reduce((s, t) => s + (have.has(t) ? weights.get(t)! : 0), 0) / total < MIN_LEFT) continue; }
    if (!passages.length) {
      // Only passages that would be judged count. In a small collection there is no crowd to stand out from, which proves less.
      const others = [...candidates.slice(i + 1), ...beside.filter((c) => !candidates.includes(c))].sort((x, y) => y.hit.score - x.hit.score).filter((c) => !(live && c.hit.lane !== 'live'));
      sure = defined.size ? 1 : round(certainty(sg, others[CROWD - 1] ? hit.score - others[CROWD - 1]!.hit.score : NO_CROWD, unknown));
      if (judged) sure = round(hit.score / FULL);
      else if (evidence) {
        // A document that says the same is no rival. Two that say it are not less certain than one.
        const next = others.find((c) => c.hit.lane === 'research' && c.hit.sourceId !== hit.sourceId && !(c.evidence && says(evidence.text, c.evidence.text)));
        sure = round(evidenceCertainty(evidence, next ? hit.score - next.hit.score : NO_CROWD));
      } else if (hit.lane === 'research' && !defined.size) {
        // The same file stored twice is no rival to itself.
        const next = others.find((c) => c.hit.lane === 'research' && c.hit.sourceId !== hit.sourceId && c.hit.text !== hit.text), inForm = closest(question, hit, weights, (t) => answersInForm(question, t) !== false), near = inForm.text ? inForm : closest(question, hit, weights);
        sure = round(documentCertainty({ cover: near.cover, form: answersInForm(question, near.text), lead: next ? hit.score - next.hit.score : NO_CROWD }));
      }
      if (sure < (judged ? o.judge!.minSupport : o.minCertainty ?? (evidence ? evidenceFloor(evidence) : hit.lane === 'research' ? MIN_DOCUMENT_CERTAINTY : MIN_CERTAINTY))) {
        // Two documents that contradict each other are close by nature. Saying so is worth more than calling both weak.
        if (hit.lane !== 'research' || judged || sure < MIN_CERTAINTY) break;
        low = true;
      }
    }
    passages.push({ hit, quote: hit.text.slice(w.from, w.to), from: w.from, focus: hit.text.slice(w.focusFrom, w.focusTo), focusFrom: w.focusFrom });
  }
  if (!passages.length && !live && first !== 'current') return refuse(first === 'draft' ? 'unapproved_evidence' : 'outdated_evidence', [...notes].sort());
  if (!passages.length) return live ? refuse('needs_live_observation', ['configuration and documents do not show what is running']) : refuse('weak_evidence', [...notes].sort());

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
    else if (a.hit.score >= lead0.hit.score - CLOSE && b.hit.score >= lead0.hit.score - CLOSE) open = true;
  }
  // Documents seldom repeat each other's sentences, so what they say about the question itself is compared as well.
  if (!defined.size && lead0.hit.lane === 'research') for (const b of passages.slice(1)) if (b.hit.lane === 'research' && b.hit.sourceId !== lead0.hit.sourceId && disagree(question, lead0.hit, b.hit, weights)) {
    // The first check may have found the same pair already.
    if (!conflicts.some((c) => c.a.chunkId === lead0.hit.chunkId && c.b.chunkId === b.hit.chunkId)) conflicts.push({ kind: 'number', a: cite(lead0), b: cite(b), resolution: 'unresolved' });
    open = true;
  }
  if (low && !open) return refuse('weak_evidence', [...notes].sort());
  const usable = passages.filter((p) => !losers.has(p));
  // A refusal that shows both sides quotes them, so it passes the last gate like an answer does.
  if (open || !usable.length) return release(abstain('conflicting_evidence', conflicts, [...notes].sort()), o, filter) ?? { ...abstain('evidence_withdrawn'), leads: [] };
  const lead = usable[0]!;

  const claims: Answer['claims'] = [], shown = new Set<string>();
  for (const p of usable) {
    const norm = p.quote.toLowerCase().replace(/\W+/g, ' ').trim(), c = cite(p);
    if (shown.has(norm) || (!defined.size && p.hit.score < lead.hit.score - SHOW)) continue;
    const claim = { text: p.quote, citations: [c] };
    const support = verifyClaim(claim, (id) => (id === p.hit.chunkId ? p.hit : null));
    if (support.verdict !== 'supported') continue;
    shown.add(norm); claims.push({ ...claim, support });
    if (claims.length >= (o.maxClaims ?? 3)) break;
  }
  if (!claims.length) return refuse('weak_evidence', [...notes].sort());
  for (const n of signsOfAge(claims, o, f)) notes.add(n);
  const answer: Answer = { status: 'answered', question, answer: claims.map((c, i) => `${c.text} [${i + 1}]`).join('\n'), claims, conflicts, reason: null, notes: [...notes].sort(), certainty: sure, leads: [] };
  const out = release(answer, o, filter);
  if (!out) return { ...abstain('evidence_withdrawn'), leads: [] };
  pinned?.steady();
  if (key !== null) {
    try {
      const current = filter();
      const dependencies = [...out.claims.flatMap((c) => c.citations), ...out.conflicts.flatMap((c) => [c.a, c.b])].map((c) => c.rightsKey);
      if (keyOf(current) !== key) return { ...abstain('evidence_withdrawn'), leads: [] };
      o.store.cache(key, out, dependencies, generation);
      if (keyOf(filter()) !== key) return { ...abstain('evidence_withdrawn'), leads: [] };
    } catch { return unavailable(); }
    pinned?.steady();
  }

  return out;
}

const AGE = new Set(['a_cited_document_was_last_checked_long_ago', 'a_cited_document_names_a_file_that_is_not_there', 'a_cited_document_names_a_file_that_could_not_be_checked']);
/** After this long without a fresh look at the source, an answer from a document says so. */
const OLD = 180 * 86_400_000;
/**
 * Signs that a cited text has fallen behind. They are notes and not refusals: an old document can still be right.
 * A path is only called missing if the index knows every file of the commit and this reader may see them all. Otherwise the note says that it
 * could not be checked, and that is the same for a hidden file and for one that does not exist.
 */
function signsOfAge(claims: Answer['claims'], o: AskOptions, f: Filter): string[] {
  const out = new Set<string>();
  for (const c of claims.flatMap((x) => x.citations)) {
    const h = o.store.recheck(c.chunkId, f);
    if (!h || (h.lane === 'code' && !/\.mdx?$/.test(h.sourceId))) continue;
    if (h.lane === 'research' && utcMs(f.now) - utcMs(h.observedAt) > OLD) out.add('a_cited_document_was_last_checked_long_ago');
    for (const m of c.quote.matchAll(/(?<![\w./-])(?:[\w-]+\/)+[\w-]+\.(?:[cm]?[jt]sx?|py|sql|toml|ya?ml)\b(?!\/)/g)) {
      const x = o.store.codePath(f, m[0]);
      if (x !== 'present') out.add(`a_cited_document_names_a_file_that_${x === 'missing' ? 'is_not_there' : 'could_not_be_checked'}`);
    }
  }
  return [...out];
}

const round = (x: number) => Math.round(x * 1000) / 1000;

/** The last gate. Every passage, conflicts included, is read again under the rights and withdrawals of this moment. */
export function release(a: Answer, o: AskOptions, filter: () => Filter): Answer | null {
  try {
    const f = filter();
    const ok = (id: string) => o.store.recheck(id, f);
    if (a.claims.some((c) => verifyClaim(c, ok).verdict !== 'supported')) return null;
    if (a.leads.some((l) => !ok(l.chunkId))) return null;
    if (a.conflicts.some((c) => !ok(c.a.chunkId) || !ok(c.b.chunkId))) return null;
    return a;
  } catch { return null; }
}

/** For a model prompt. The marker is random, so text inside a passage cannot close its own block. */
export function untrustedBlock(c: Pick<Citation, 'quote'>, marker = randomBytes(16).toString('hex')): string {
  return `BEGIN_EVIDENCE_UNTRUSTED_${marker}\n${c.quote}\nEND_EVIDENCE_UNTRUSTED_${marker}`;
}
