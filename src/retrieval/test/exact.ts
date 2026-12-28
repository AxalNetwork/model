import { DatabaseSync } from 'node:sqlite';
import { dot } from '../embed.ts';
import { terms } from '../text.ts';

/**
 * The search as it was before it was bounded: every match in a map, everything sorted, then cut. It is slow and easy to follow, and says what
 * the real one has to return. `open` names the sources the reader may see, worked out by the test and not by the store.
 */
export function exact(path: string, query: string, open: ReadonlySet<string>, limit: number, vector?: { model: string; query: Float32Array }, o: { related?: (t: string) => string[]; file?: number; deep?: number } = {}) {
  const db = new DatabaseSync(path); db.exec('CREATE VIRTUAL TABLE temp.lex_term USING fts5vocab(main, lex, instance)');
  try {
    const chunks = new Map(db.prepare('SELECT c.id, c.chunk_id name, c.source, c.length, s.source_id sid FROM chunk c JOIN source s ON s.id=c.source').all().filter((c) => open.has(c.sid as string)).map((c) => [c.id as number, c as { name: string; source: number; length: number }]));
    const lengths = new Map<number, number>(); let all = 0; for (const c of chunks.values()) { all += c.length; lengths.set(c.source, (lengths.get(c.source) ?? 0) + c.length); }
    const n = chunks.size, files = open.size, avg = all / n || 1, avgFile = all / (files || 1) || 1, lexical = new Map<number, number>(), whole = new Map<number, number>();
    const rarity = (df: number, of: number) => Math.log(1 + (of - df + 0.5) / (df + 0.5));
    const posting = (t: string) => (db.prepare("SELECT doc id, sum(CASE col WHEN 'head' THEN 2 ELSE 1 END) tf FROM temp.lex_term WHERE term=? GROUP BY doc").all(t) as { id: number; tf: number }[]).filter((r) => chunks.has(r.id));
    for (const t of new Set(terms(query))) {
      const idf = rarity(posting(t).length, n), best = new Map<number, number>(), bestFile = new Map<number, number>();
      for (const [w, share] of [[t, 1], ...(o.related?.(t) ?? []).map((x) => [x, 0.4] as const)] as const) {
        const list = posting(w), weight = share * Math.min(idf, rarity(list.length, n)), perFile = new Map<number, number>();
        for (const { id, tf } of list) { const c = chunks.get(id)!; best.set(id, Math.max(best.get(id) ?? 0, (weight * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * c.length) / avg)))); perFile.set(c.source, (perFile.get(c.source) ?? 0) + tf); }
        if (o.file) for (const [src, tf] of perFile) bestFile.set(src, Math.max(bestFile.get(src) ?? 0, (share * rarity(perFile.size, files) * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * lengths.get(src)!) / avgFile))));
      }
      for (const [id, s] of best) lexical.set(id, (lexical.get(id) ?? 0) + s);
      for (const [src, s] of bestFile) whole.set(src, (whole.get(src) ?? 0) + s);
    }
    const passage = new Map(lexical); if (o.file) for (const [id, s] of lexical) lexical.set(id, s + o.file * whole.get(chunks.get(id)!.source)!);
    const sort = (m: Iterable<[number, number]>) => [...m].sort((a, b) => b[1] - a[1] || a[0] - b[0]), order = (m: Map<number, number>) => sort(m).slice(0, Math.max(limit * 5, 50));
    let final = new Map(order(lexical));
    if (vector) {
      const sim = new Map<number, number>();
      for (const r of db.prepare('SELECT chunk, data FROM vector WHERE model=?').all(vector.model)) if (chunks.has(r.chunk as number)) sim.set(r.chunk as number, dot(vector.query, new Float32Array((r.data as Uint8Array).slice().buffer)));
      const lists = [order(lexical), order(sim)]; final = new Map(); for (const l of lists) l.forEach(([id], i) => final.set(id, (final.get(id) ?? 0) + 1 / (60 + i)));
    }
    const chosen = sort(final).slice(0, limit);
    if (o.deep) { const lead = new Set<number>(), have = new Set(chosen.map(([id]) => id)); for (const [id] of chosen) { if (lead.size >= o.deep) break; lead.add(chunks.get(id)!.source); } chosen.push(...sort([...lexical].filter(([id]) => lead.has(chunks.get(id)!.source) && !have.has(id)).map(([id, x]) => [id, vector ? 0 : x])).slice(0, limit)); }
    return { allowed: files, hits: chosen.map(([id, score]) => ({ chunkId: chunks.get(id)!.name, score, passageScore: passage.get(id) ?? 0, fileScore: whole.get(chunks.get(id)!.source) ?? 0 })) };
  } finally { db.close(); }
}
