import { digestOf, sha256 } from '#shared';
import { refuse } from './error.ts';

const RUN = 8;
const words = (t: string): string[] => t.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
const runs = (t: string): string[] => { const w = words(t); return w.slice(0, Math.max(0, w.length - RUN + 1)).map((_, i) => w.slice(i, i + RUN).join(' ')); };
/** What could be a name in a text: a commit, a record, a digest, an issue such as #12. A bare number is not one. */
const names = (t: string): string[] => { const s = t.normalize('NFKC').toLowerCase(); return [...new Set([...(s.match(/[^\s"'`,;()<>[\]{}]+/gu) ?? []).map((w) => w.replace(/[.:!?]+$/u, '')), ...(s.match(/[\p{L}\p{N}_]+/gu) ?? []), ...(s.match(/#\p{N}+/gu) ?? [])])].filter((w) => w && !/^\p{N}+$/u.test(w)); };
const mark = (salt: string, kind: 'key' | 'run', v: string) => sha256(JSON.stringify([salt, kind, v]));

export type SealedCase = { id: string; /** Issue, commit, record or file digests that identify the case. */ keys: string[]; texts: string[] };
export type HoldoutFile = { format: 'holdout/1'; salt: string; cases: number; keys: string[]; runs: string[]; digest: string };

/** Made where the sealed cases live. It holds hashes only, so whoever checks a lesson never sees a case. */
export function holdoutFile(cases: readonly SealedCase[], salt: string): HoldoutFile {
  const set = (xs: string[]) => [...new Set(xs)].sort();
  const body = {
    format: 'holdout/1' as const, salt, cases: cases.length,
    keys: set(cases.flatMap((c) => [c.id, ...c.keys]).map((k) => mark(salt, 'key', k.toLowerCase()))),
    runs: set(cases.flatMap((c) => c.texts).flatMap(runs).map((r) => mark(salt, 'run', r))),
  };
  return { ...body, digest: digestOf(body) };
}

/**
 * Answers one question: does this text or reference come from the sealed set? It finds a shared name,
 * also inside a sentence, or eight words in a row. It does not find a paraphrase or a shortened commit, so the reviewer still has to look for one.
 */
export class HoldoutGuard {
  readonly digest: string;
  readonly #f: HoldoutFile; readonly #keys: Set<string>; readonly #runs: Set<string>;
  constructor(f: HoldoutFile) {
    const { digest, ...body } = f;
    // An empty set would clear everything, which looks the same as a check that ran.
    if (f.format !== 'holdout/1' || digestOf(body) !== digest || !f.salt || !f.keys.length) refuse('HOLDOUT_GUARD_UNAVAILABLE', 'the holdout file is empty or damaged');
    this.#f = f; this.digest = digest; this.#keys = new Set(f.keys); this.#runs = new Set(f.runs);
  }
  overlaps(texts: readonly string[], keys: readonly string[]): boolean {
    return [...keys, ...texts.flatMap(names)].some((k) => this.#keys.has(mark(this.#f.salt, 'key', k.toLowerCase()))) || texts.some((t) => runs(t).some((r) => this.#runs.has(mark(this.#f.salt, 'run', r))));
  }
}
