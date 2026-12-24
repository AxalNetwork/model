/** Chooses the tests near a change. The code graph (#8) can replace `importSelection` behind the same type. */
import { posix } from 'node:path';
import type { Tree } from './tree.ts';

export interface Selection { tests: string[]; gaps: string[] }
export type TestSelector = (tree: Tree, changed: readonly string[]) => Selection;

const TEST = /\.test\.[cm]?[jt]s$/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"]+)\1/g;

/** Follows relative imports backwards. Imports it cannot resolve are returned as gaps, not dropped. */
export const importSelection: TestSelector = (tree, changed) => {
  const importers = new Map<string, Set<string>>();
  const gaps: string[] = [];
  for (const [path, text] of tree) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    if (/\bimport\s*\(\s*(?!['"])/.test(text)) gaps.push(`${path}: computed import`);
    for (const m of text.matchAll(IMPORT)) {
      if (!m[2]!.startsWith('.')) continue;
      const target = posix.normalize(posix.join(posix.dirname(path), m[2]!));
      const hit = [target, `${target}.ts`, `${target}.js`, `${target}/index.ts`].find((t) => tree.has(t));
      if (!hit) { gaps.push(`${path}: unresolved import ${m[2]}`); continue; }
      importers.set(hit, (importers.get(hit) ?? new Set()).add(path));
    }
  }
  const seen = new Set(changed);
  for (const path of seen) for (const user of importers.get(path) ?? []) seen.add(user); // a Set visits items added during the loop
  return { tests: [...seen].filter((p) => TEST.test(p) && tree.has(p)).sort(), gaps: gaps.sort() };
};
