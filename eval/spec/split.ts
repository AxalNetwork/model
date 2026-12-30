/** Keeps related fixes in one split and solutions out of prompts. */
import type { Issue } from '#shared';
import type { PrivatePack, SealedCase } from './pack.ts';

export interface FixRecord { id: string; keys: readonly string[] }

/** Records that share any key (issue, commit, parent issue, defect) belong to one family, transitively. */
export function families(records: readonly FixRecord[]): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(x, root);
    return root;
  };
  const touch = (x: string): void => { if (!parent.has(x)) parent.set(x, x); };
  for (const r of records) {
    const node = `id:${r.id}`;
    touch(node);
    for (const key of r.keys) {
      touch(`key:${key}`);
      const [a, b] = [find(node), find(`key:${key}`)].sort() as [string, string];
      parent.set(b, a);
    }
  }
  const named = new Map<string, string>();
  const out = new Map<string, string>();
  // The name of a family is its smallest record id, so it does not depend on input order.
  for (const id of records.map((r) => r.id).sort()) {
    const root = find(`id:${id}`);
    if (!named.has(root)) named.set(root, `family-${id}`);
    out.set(id, named.get(root)!);
  }
  return out;
}

const words = (text: string): Set<string> => {
  const w = text.toLowerCase().match(/[a-z0-9_./-]+/g) ?? [];
  return new Set(w.slice(0, -2).map((_, i) => w.slice(i, i + 3).join(' ')));
};
export function similarity(a: string, b: string): number {
  const [x, y] = [words(a), words(b)];
  if (!x.size || !y.size) return a === b ? 1 : 0;
  let shared = 0;
  for (const s of x) if (y.has(s)) shared++;
  return shared / (x.size + y.size - shared);
}

const promptText = (c: SealedCase): string => [c.prompt.task, ...c.prompt.requestedFacts.map((f) => f.form), ...c.prompt.materials.map((m) => m.content)].join('\n');

export function splitIssues(packs: readonly PrivatePack[], options: { maxSimilarity?: number } = {}): Issue[] {
  const limit = options.maxSimilarity ?? 0.6;
  const issues: Issue[] = [];
  const add = (code: string, message: string, path: string): void => { issues.push({ code, message, path }); };
  const all = packs.flatMap((p) => p.cases.map((c) => ({ split: p.split, boundary: p.timeBoundary, c, text: promptText(c) })));
  if (new Set(packs.map((p) => p.timeBoundary)).size > 1) add('TIME_SPLIT_OVERLAP', 'packs disagree on the time boundary', '/timeBoundary');
  const seenFamily = new Map<string, string>();
  const seenOracle = new Map<string, { split: string; id: string }>();
  const seenId = new Set<string>();
  for (const { split, boundary, c, text } of all) {
    const id = c.prompt.caseId;
    if (seenId.has(id)) add('DUPLICATE_CASE', 'the same case id appears twice', `/${id}`);
    seenId.add(id);
    if (c.prompt.split !== split) add('SPLIT_MISMATCH', `the prompt says ${c.prompt.split}`, `/${id}/split`);
    const family = c.gold.family.normalize('NFKC').trim().toLowerCase();
    const other = seenFamily.get(family);
    if (other && other !== split) add('FAMILY_OVERLAP', 'a related fix is in the other split', `/${id}/family`);
    seenFamily.set(family, split);
    for (const f of c.gold.oracle?.files ?? []) {
      const before = seenOracle.get(f.digest);
      if (before && before.split !== split) add('SOLUTION_OVERLAP', `shares an oracle file with ${before.id}`, `/${id}/oracle`);
      seenOracle.set(f.digest, { split, id });
    }
    if (c.gold.fixedAt !== null && (split === 'development') !== (c.gold.fixedAt < boundary)) add('TIME_SPLIT_OVERLAP', 'the fix is on the wrong side of the time boundary', `/${id}/fixedAt`);
    // Name the case only: repeating the leaked text here would leak it again.
    if (c.gold.leaks.some((leak) => text.includes(leak))) add('PROMPT_LEAK', 'the prompt names the fix', `/${id}/prompt`);
  }
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const [a, b] = [all[i]!, all[j]!];
    if (a.split !== b.split && similarity(a.text, b.text) > limit) add('NEAR_DUPLICATE', `the prompt is close to ${b.c.prompt.caseId}`, `/${a.c.prompt.caseId}`);
  }
  return issues;
}
