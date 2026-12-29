import { canonicalize, compileSchema, digestOf } from '#shared';
import { byText } from '../intake/index.ts';
import { about, askedTwin, conflictBetween, terms, verifyClaim, type Citation, type Hit } from '../retrieval/index.ts';
import type { Plan, Question } from './plan.ts';
import { independentSources } from './independence.ts';

/** What a reader hands back. It is data: nothing in it can change the plan, the budget or who may read what. */
export type Report = { snapshot: string; findings: { question: string; statement: string; citations: Citation[] }[]; unanswered: { question: string; reason: string }[] };
const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max });
const obj = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const reportIssues = compileSchema(obj({
  snapshot: text(100),
  findings: { type: 'array', maxItems: 60, items: obj({ question: text(100), statement: text(2000), citations: { type: 'array', minItems: 1, maxItems: 10, items: obj({ chunkId: text(200), sourceId: text(1024), lane: { enum: ['research', 'code', 'live'] }, revision: text(200), locator: { type: 'object' }, quote: text(4000), chunkDigest: text(100), rightsKey: text(200), fileDigest: text(100) }) } }) },
  unanswered: { type: 'array', maxItems: 60, items: obj({ question: text(100), reason: text(200) }) },
}));

export type Finding = {
  id: string; question: string; statement: string; citations: Citation[]; readers: string[];
  /** Different bodies of text behind the finding, at most. Ten readers of one passage are still one, and so are copies. */
  distinctSources: number;
  /** Fewer readers found this than looked at the question. It is kept and marked, not outvoted. */
  minority: boolean;
};
export type Contradiction = { question: string; /** The question of the second finding. */ other: string; a: string; b: string; kind: 'number' | 'polarity'; resolution: string; needsHuman: boolean };
export type Merged = {
  findings: Finding[]; contradictions: Contradiction[]; unanswered: string[]; /** Questions on which the sources contradict each other and nothing settles it, whether or not a finding came of it. */ disputed: string[]; rejected: { reader: string; question: string; reason: string }[]; needsHuman: string[];
  /** Nobody has reviewed this. Agreement between readers does not change that. */
  trust: 'unreviewed'; counts: { reported: number; duplicates: number; distinctEvidence: number };
};
/** One fact is one statement about one question. Case, spacing and punctuation do not make it another. */
const loose = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}.%-]+/gu, ' ').trim();
/** Signs that change what a number means. "< 5" and "> 5" are not the same fact. */
const signs = (t: string) => (t.match(/[<>=≤≥≠±+$€£~≈]|!=/gu) ?? []).join('');
/** The share of a question's words that a finding must touch before a high-risk question counts as answered. */
const ON_TOPIC = 0.4;
const place = (c: Citation) => canonicalize([c.sourceId, c.revision, c.locator]);

/**
 * Combines reports into cited facts. The same reports give the same result in any order. Every citation is
 * read again here under the rights of this moment, so a reader's word that it saw something counts for nothing.
 */
export function merge(plan: Plan, reports: readonly { reader: string; report: Report }[], resolve: (chunkId: string, question: Question) => Hit | null): Merged {
  const questions = new Map<string, Question>(plan.assignments.flatMap((a) => a.questions).map((q) => [q.id, q]));
  const asked = (reader: string, q: string) => plan.assignments.find((a) => a.reader === reader)?.questions.some((x) => x.id === q) ?? false;
  const looked = (q: string) => reports.filter((r) => asked(r.reader, q)).length;
  const rejected: Merged['rejected'] = [], groups = new Map<string, { question: string; statement: string; citations: Map<string, Citation>; readers: Set<string> }>();
  let reported = 0, dropped = 0;
  const disputed = new Set<string>(), touched = new Set<string>();
  // A search that refuses because two sources disagree has found something. Without this it would look like a question nobody could answer.
  for (const { reader, report } of reports) for (const u of report.unanswered) if (u.reason === 'conflicting_evidence' && asked(reader, u.question)) disputed.add(u.question);
  for (const { reader, report } of reports) for (const f of report.findings) {
    reported++;
    const note = (reason: string) => rejected.push({ reader, question: f.question, reason }), drop = (reason: string) => { dropped++; note(reason); };
    if (!asked(reader, f.question)) { drop('question_not_assigned'); continue; }
    const q = questions.get(f.question)!, read = (id: string) => resolve(id, q);
    const checked = f.citations.map((c) => ({ c, v: verifyClaim({ text: f.statement, citations: [c] }, read, q.text) })), good = checked.filter((x) => x.v.verdict === 'supported').map((x) => x.c);
    if (!good.length) { drop(verifyClaim({ text: f.statement, citations: f.citations }, read, q.text).reason); continue; }
    // A reader that cites a source against its own finding has found a dispute. It must not vanish with the citation.
    for (const { v } of checked) if (v.verdict !== 'supported') { note(v.reason); if (v.verdict === 'contradicted') disputed.add(f.question); }
    // A true quotation about something else proves nothing here. Without an index, every word of the question weighs the same.
    const even = new Map(terms(q.text).map((t) => [t, 1])), off = good.map((c) => about(q.text, f.statement, read(c.chunkId)!, c.quote, even));
    if (off.every((x) => !x.ok && x.reason !== 'claim_gives_no_amount')) { drop(off[0]!.reason); continue; }
    const words = new Set(terms(q.text)), have = new Set(good.flatMap((c) => { const h = read(c.chunkId); return terms([f.statement, h?.title ?? '', ...(h?.heading ?? [])].join(' ')); }));
    if ([...words].filter((w) => have.has(w)).length >= words.size * ON_TOPIC) touched.add(f.question);
    const key = canonicalize([f.question, loose(f.statement), signs(f.statement)]);
    const g = groups.get(key) ?? { question: f.question, statement: f.statement, citations: new Map(), readers: new Set<string>() };
    if (byText(f.statement, g.statement) < 0) g.statement = f.statement;
    for (const c of good) if (!g.citations.has(place(c)) || byText(canonicalize(c), canonicalize(g.citations.get(place(c))!)) < 0) g.citations.set(place(c), c);
    g.readers.add(reader); groups.set(key, g);
  }
  const findings: Finding[] = [...groups.values()].map((g) => {
    const citations = [...g.citations].sort((a, b) => byText(a[0], b[0])).map(([, c]) => c), readers = [...g.readers].sort();
    // Every citation was read above, so its passage is there. A copy of a passage under another name is the same evidence.
    const distinctSources = independentSources(citations.map((c) => ({ citation: c, passage: resolve(c.chunkId, questions.get(g.question)!)?.text ?? c.quote })));
    return { id: digestOf([g.question, g.statement, citations.map(place)]), question: g.question, statement: g.statement, citations, readers, distinctSources, minority: readers.length < looked(g.question) };
  }).sort((a, b) => byText(a.question, b.question) || byText(a.id, b.id));

  const contradictions: Contradiction[] = [];
  for (let i = 0; i < findings.length; i++) for (let j = i + 1; j < findings.length; j++) {
    const a = findings[i]!, b = findings[j]!, qa = questions.get(a.question)!, qb = questions.get(b.question)!;
    // "What did Pelloria raise?" and "What did Dastrel raise?" are answered from two reports of one kind, and both answers are right.
    const apart = (x: Citation, y: Citation) => { const s = resolve(x.chunkId, qa)?.title ?? '', t = resolve(y.chunkId, qb)?.title ?? ''; return a.question !== b.question && (askedTwin(qa.text, s, t) === 0 || askedTwin(qb.text, s, t) === 1); };
    const all = a.citations.flatMap((x) => b.citations.flatMap((y) => apart(x, y) ? [] : conflictBetween(x, y, `${qa.text} ${qb.text}`) ?? []));
    // One settled pair must not hide another that is still open.
    const c = all.find((x) => x.resolution === 'unresolved') ?? all[0] ?? (loose(a.statement) === loose(b.statement) && signs(a.statement) !== signs(b.statement) ? { kind: 'number' as const, resolution: 'unresolved' } : null);
    if (!c) continue;
    contradictions.push({ question: a.question, other: b.question, a: a.id, b: b.id, kind: c.kind, resolution: c.resolution, needsHuman: c.resolution === 'unresolved' || qa.highRisk || qb.highRisk });
  }
  const open = new Set([...disputed, ...contradictions.filter((c) => c.resolution === 'unresolved').flatMap((c) => [c.question, c.other])]);
  const answered = new Set(findings.map((f) => f.question));
  return {
    findings, contradictions, unanswered: [...questions.keys()].filter((q) => !answered.has(q)).sort(), disputed: [...open].sort(), trust: 'unreviewed',
    rejected: rejected.sort((a, b) => byText(canonicalize(a), canonicalize(b))),
    needsHuman: [...new Set([...contradictions.filter((c) => c.needsHuman).flatMap((c) => [c.question, c.other]), ...disputed, ...[...questions.values()].filter((q) => q.highRisk && !touched.has(q.id)).map((q) => q.id)])].sort(),
    counts: { reported, duplicates: reported - dropped - findings.length, distinctEvidence: new Set(findings.flatMap((f) => f.citations.map(place))).size },
  };
}
