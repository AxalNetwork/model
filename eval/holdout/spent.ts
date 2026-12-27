/**
 * A case that anybody could read is spent for good: it tests for regressions and never qualifies a system. The commitments
 * of a pack are salted, so a public case that comes back in a new pack looks new. Its words do not.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PrivatePack } from '../spec/index.ts';

const ROOT = join(import.meta.dirname, '../..');
/** Every place of this repository that holds cases, questions, fixtures or reports about them. */
export const PUBLIC_FOLDERS = ['fixtures', 'eval', 'bench', 'docs', 'drills', 'adapters', 'src', 'test', 'security', 'packages'] as const;
const RUN = 8;
/** This share of the word groups of a task may also be public, because tasks share set phrases such as how to answer. */
export const PUBLIC_SHARE = 0.3;
const words = (t: string): string[] => t.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
const runs = (t: string): string[] => { const w = words(t); return w.length < RUN ? (w.length ? [w.join(' ')] : []) : w.slice(0, w.length - RUN + 1).map((_, i) => w.slice(i, i + RUN).join(' ')); };

/** Word groups of everything that was given, to compare tasks with. A task of fewer than eight words is compared whole with single lines. */
export class PublicText {
  readonly #runs = new Set<string>();
  add(text: string): this { for (const r of runs(text)) this.#runs.add(r); for (const line of text.split(/\n|\\n|"/)) if (words(line).length < RUN) for (const r of runs(line)) this.#runs.add(r); return this; }
  share(task: string): number { const r = runs(task); return r.length ? r.filter((x) => this.#runs.has(x)).length / r.length : 0; }
}

let own: PublicText | null = null;
/** Everything in this repository. It is read once per process. */
export function repositoryText(): PublicText {
  if (own) return own;
  const all = new PublicText();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile() && /\.(?:json|jsonl|txt|md|ts|mjs|py|csv)$/.test(e.name)) all.add(readFileSync(path, 'utf8'));
    }
  };
  for (const f of PUBLIC_FOLDERS) walk(join(ROOT, f));
  return own = all;
}

/** How many cases of a pack were readable. It gives a number, because a case id would tell more. */
export const readableCases = (pack: PrivatePack, texts: readonly PublicText[]): number => pack.cases.filter((c) => texts.some((t) => t.share(c.prompt.task) > PUBLIC_SHARE)).length;
