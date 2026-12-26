import { digestOf, sha256 } from '#shared';
import { terms } from '../retrieval/index.ts';
import { refuse } from './error.ts';

const RUN = 8, /** Shorter texts are too common to refuse on. */ SHORT = 5;
/** Characters that are not shown would hide any copy. */
const clean = (t: string): string => t.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
const words = (t: string): string[] => t.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
const runs = (t: string, n = RUN): string[] => { const w = words(t); return w.slice(0, Math.max(0, w.length - n + 1)).map((_, i) => w.slice(i, i + n).join(' ')); };
type Issue = { repo: string | null; n: string };
const ISSUES = [/(?:([\w.-]{1,100}\/[\w.-]{1,100})\/)?(?:issues|pulls?)\/(\d+)/g, /([\w.-]{1,100}\/[\w.-]{1,100})?#(\d+)(?![\p{L}\p{N}])/gu, /()\b(?:issues?|prs?|pull[ -]requests?|gh)(?![\p{L}\p{N}])[\s:#_*-]*(?:(?:no|nr|number)\b\.?\s*#?)?(\d+(?:\s*(?:,|and|&|or)\s*#?\d+)*)/gu];
/** Issues and pull requests in a text, as a link, with or without a repository, as #12, PR 12, GH-12 or issues 12 and 13. */
const issues = (t: string): Issue[] => ISSUES.flatMap((re) => [...t.toLowerCase().matchAll(re)].flatMap((m) => m[2]!.match(/\d+/g)!.map((n) => ({ repo: m[1] || null, n }))));
/** A sealed issue is guarded with its repository and as a bare number. A number of another named repository is another issue. */
const sealedMarks = (key: string): string[] => (/^\d+$/.test(key) ? [{ repo: null, n: key }] : issues(key)).flatMap(({ repo, n }) => [repo ? `issue ${repo}#${n}` : `issue *#${n}`, `issue #${n}`]);
const issueMarks = (t: string): string[] => issues(t).flatMap(({ repo, n }) => (repo ? [`issue ${repo}#${n}`, `issue *#${n}`] : [`issue #${n}`]));
/** What could be a name in a text: a commit, a record, a digest, an issue such as #12. A bare number is not one. */
const names = (t: string): string[] => { const s = t.normalize('NFKC').toLowerCase(); return [...new Set([...(s.match(/[^\s"'`,;()<>[\]{}]+/gu) ?? []).map((w) => w.replace(/[.:!?]+$/u, '')), ...(s.match(/[\p{L}\p{N}_]+/gu) ?? [])])].filter((w) => w && !/^\p{N}+$/u.test(w)); };
const mark = (salt: string, kind: 'key' | 'run' | 'short', v: string) => sha256(JSON.stringify([salt, kind, v]));

export type SealedCase = { id: string; /** Issue, commit, record or file digests that identify the case. */ keys: string[]; texts: string[] };
export type HoldoutFile = { format: 'holdout/3'; salt: string; cases: number; keys: string[]; short: string[]; runs: string[]; /** Sealed texts shorter than a run, whole, and how many words they have. */ brief: string[]; briefLengths: number[]; /** Cases without a text that could be compared. Only their keys are guarded. */ keysOnly: number; meaning: string[]; code: string[]; shape: string[]; digest: string };

/** A shortened commit or digest is known by its first seven characters. It needs a letter and a digit, or words and dates would count. */
const HEX = /^(?:sha256:)?(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])([0-9a-f]{7})[0-9a-f]{0,57}$/;
const shorts = (t: string): string[] => names(t).flatMap((w) => HEX.exec(w)?.[1] ?? []);

/*
 * A paraphrase keeps most of the subject words and loses their order, and copied code with new names keeps its form.
 * Both are compared by MinHash: the share of equal slots estimates the share of common features. A slot holds one byte
 * of a salted hash, so a sketch does not give back the words it was made from. The limits are measured, see MEMORY.md.
 */
const SLOTS = 256, FEWEST = 12, SEALED_WORDS = 80, SCALES = [40, 80, 160];
export const MEANING_LIMIT = 0.17, CODE_LIMIT = 0.36, SHAPE_LIMIT = 0.42;
const KEYWORDS = new Set('if else for while do switch case return const let var function async await new throw try catch finally of in typeof class export import default null undefined true false break continue def and or not'.split(' '));
/** Code with every name and text replaced, in groups of six tokens. */
function form(t: string): string[] {
  const w = (t.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ' ').match(/"[^"\n]*"|'[^'\n]*'|`[^`]*`|[A-Za-z_$][\w$]*|\d+|=>|===?|!==?|&&|\|\||\?\?|[^\s\w]/g) ?? []).filter((x) => x !== ';' && x !== ',').map((x) => (KEYWORDS.has(x) ? x : /^[A-Za-z_$]/.test(x) ? 'I' : /^['"`]/.test(x) ? 'S' : x));
  // Prose has almost no operators, and its form says nothing.
  return w.filter((x) => /^[=(){}[\]<>&|?+*-]/.test(x)).length * 4 < w.length ? [] : w.slice(0, Math.max(0, w.length - 5)).map((_, i) => w.slice(i, i + 6).join(' '));
}
function sketch(salt: string, features: readonly string[]): Uint8Array | null {
  const set = new Set(features);
  if (set.size < FEWEST) return null;
  const low = new Uint32Array(SLOTS).fill(0xffffffff);
  for (const f of set) {
    const h = sha256(JSON.stringify([salt, 'sketch', f])).slice(-32), a = parseInt(h.slice(0, 8), 16), b = parseInt(h.slice(8, 16), 16) | 1, c = parseInt(h.slice(16, 24), 16);
    for (let i = 0; i < SLOTS; i++) { let x = Math.imul(a + Math.imul(i, b), 0x9e3779b1) ^ c; x = Math.imul(x ^ (x >>> 15), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); x = (x ^ (x >>> 16)) >>> 0; if (x < low[i]!) low[i] = x; }
  }
  return Uint8Array.from(low, (x) => x & 0xff);
}
/** Share of common features. Two different bytes still agree once in 256, which is taken out again. */
const alike = (a: Uint8Array, b: Uint8Array): number => { let n = 0; for (let i = 0; i < SLOTS; i++) if (a[i] === b[i]) n++; return Math.max(0, (n / SLOTS - 1 / 256) / (1 - 1 / 256)); };
/** Pieces of a text, half overlapping, so a sealed passage is also found inside a longer one. */
function pieces(t: string, sizes: readonly number[]): string[] {
  const at = [...t.matchAll(/\S+/g)].map((m) => m.index), out = new Set([t]);
  for (const n of sizes) if (at.length > n) for (let i = 0; ; i += n >> 1) { const from = Math.min(i, at.length - n); out.add(t.slice(at[from], at[from + n] ?? t.length)); if (from + n >= at.length) break; }
  return [...out];
}
const sketches = (salt: string, texts: readonly string[], sizes: readonly number[], of: (t: string) => string[]) => texts.flatMap((t) => pieces(t, sizes)).flatMap((p) => { const s = sketch(salt, of(p)); return s ? [s] : []; });
/** Two pieces of code from one system share many words by habit, so code is held to a higher limit than prose. */
const prose = (t: string) => (form(t).length ? [] : terms(t)), code = (t: string) => (form(t).length ? terms(t) : []);
const packed = (xs: Uint8Array[]) => [...new Set(xs.map((x) => Buffer.from(x).toString('base64')))].sort();

/** Made where the sealed cases live. It holds hashes only, so whoever checks a lesson never sees a case. */
export function holdoutFile(cases: readonly SealedCase[], salt: string): HoldoutFile {
  const set = (xs: string[]) => [...new Set(xs)].sort();
  const texts = cases.flatMap((c) => c.texts).map(clean), count = (t: string) => words(t).length, brief = texts.filter((t) => count(t) >= SHORT && count(t) < RUN);
  const body = {
    format: 'holdout/3' as const, salt, cases: cases.length,
    keys: set(cases.flatMap((c) => [c.id, ...c.keys, ...c.keys.map(clean).flatMap(sealedMarks)]).map(clean).map((k) => mark(salt, 'key', k.toLowerCase()))),
    short: set(cases.flatMap((c) => c.keys).flatMap(shorts).map((k) => mark(salt, 'short', k))),
    runs: set(texts.flatMap((t) => runs(t)).map((r) => mark(salt, 'run', r))),
    brief: set(brief.map((t) => mark(salt, 'run', words(t).join(' ')))), briefLengths: [...new Set(brief.map(count))].sort(), keysOnly: cases.filter((c) => !c.texts.some((t) => count(clean(t)) >= SHORT)).length,
    meaning: packed(sketches(salt, texts, [SEALED_WORDS], prose)), code: packed(sketches(salt, texts, [SEALED_WORDS], code)), shape: packed(sketches(salt, texts, [SEALED_WORDS], form)),
  };
  return { ...body, digest: digestOf(body) };
}

/**
 * Answers one question: does this text or reference come from the sealed set? It finds a shared name, also inside a
 * sentence or shortened, eight words in a row, a retelling in other words, and code under other names. A retelling that
 * also changes the subject words, or one in another language, still passes, so the reviewer has to look too.
 */
export class HoldoutGuard {
  readonly digest: string;
  readonly #f: HoldoutFile; readonly #keys: Set<string>; readonly #short: Set<string>; readonly #runs: Set<string>; readonly #brief: Set<string>; readonly #meaning: Uint8Array[]; readonly #code: Uint8Array[]; readonly #shape: Uint8Array[];
  constructor(f: HoldoutFile) {
    const { digest, ...body } = f;
    // An empty set would clear everything, which looks the same as a check that ran.
    if (f.format !== 'holdout/3' || digestOf(body) !== digest || !f.salt || !f.keys.length) refuse('HOLDOUT_GUARD_UNAVAILABLE', 'the holdout file is empty, damaged or of an older format');
    const open = (xs: string[]) => xs.map((x) => Uint8Array.from(Buffer.from(x, 'base64')));
    this.#f = f; this.digest = digest; this.#keys = new Set(f.keys); this.#short = new Set(f.short); this.#runs = new Set(f.runs); this.#brief = new Set(f.brief); this.#meaning = open(f.meaning); this.#code = open(f.code); this.#shape = open(f.shape);
    if ([...this.#meaning, ...this.#code, ...this.#shape].some((x) => x.length !== SLOTS)) refuse('HOLDOUT_GUARD_UNAVAILABLE', 'a sketch in the holdout file has the wrong size');
  }
  /** Cases of which only the keys are guarded. The reviewer has to know about them. */
  get keysOnly(): number { return this.#f.keysOnly; }
  get cases(): number { return this.#f.cases; }
  overlaps(given: readonly string[], names_: readonly string[]): boolean {
    const { salt, briefLengths } = this.#f, texts = given.map(clean), keys = names_.map(clean);
    if (texts.some((t) => briefLengths.some((n) => runs(t, n).some((r) => this.#brief.has(mark(salt, 'run', r)))))) return true;
    return [...keys, ...texts.flatMap(names), ...[...keys, ...texts].flatMap(issueMarks)].some((k) => this.#keys.has(mark(salt, 'key', k.toLowerCase()))) || [...keys, ...texts].flatMap(shorts).some((k) => this.#short.has(mark(salt, 'short', k)))
      || texts.some((t) => runs(t).some((r) => this.#runs.has(mark(salt, 'run', r)))) || this.closeness(texts).some((x) => x.share >= x.limit);
  }
  /** How near the texts come to any sealed text. It names no case. */
  closeness(texts: readonly string[]): { of: 'prose' | 'code' | 'shape'; share: number; limit: number }[] {
    // Short fields are read together, or a retelling cut into small fields would pass.
    const all = [...texts, texts.join('\n')], most = (known: Uint8Array[], of: (t: string) => string[]) => { let m = 0; if (known.length) for (const s of sketches(this.#f.salt, all, SCALES, of)) for (const k of known) m = Math.max(m, alike(s, k)); return m; };
    return [{ of: 'prose', share: most(this.#meaning, prose), limit: MEANING_LIMIT }, { of: 'code', share: most(this.#code, code), limit: CODE_LIMIT }, { of: 'shape', share: most(this.#shape, form), limit: SHAPE_LIMIT }];
  }
}
