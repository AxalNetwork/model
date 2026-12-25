/** What a first visit downloads: the entry and everything it imports statically. Same idea as StudioOS's budget script. */
import { brotliCompressSync, constants } from 'node:zlib';
import type { Observation } from '../contract.ts';

export type Modules = Readonly<Record<string, string>>;
const STATIC = /(?:^|\n)\s*(?:import|export)\s(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/g;

export function observeBundle(modules: Modules, entry = 'main.js'): Observation {
  const seen = new Set([entry]);
  for (const name of seen) {
    const text = modules[name];
    if (text === undefined) throw new Error(`missing module ${name}`);
    for (const m of text.matchAll(STATIC)) seen.add(m[1]!.replace(/^\.\//, ''));
  }
  const brotli = (t: string): number => brotliCompressSync(t, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  return { 'bundle.critical_files': seen.size, 'bundle.entry_raw_bytes': Buffer.byteLength(modules[entry]!), 'bundle.critical_brotli_bytes': [...seen].reduce((t, n) => t + brotli(modules[n]!), 0) };
}

/** Text that does not compress away. */
const filler = (n: number, seed: number): string => Array.from({ length: n }, (_, i) => `export const v${i} = ${JSON.stringify(((seed + i) * 2654435761 % 4294967296).toString(36))};`).join('\n');
export const BUNDLE_BASELINE: Modules = {
  'main.js': `import './app.js';\nconst admin = () => import('./admin.js');\nexport { admin };\n${filler(200, 1)}`, 'app.js': filler(300, 2), 'admin.js': filler(400, 3),
};
export const BUNDLE_VARIANTS = {
  control: { ...BUNDLE_BASELINE, 'app.js': `${BUNDLE_BASELINE['app.js']}\n// a comment\n` },
  eagerAdmin: { ...BUNDLE_BASELINE, 'main.js': BUNDLE_BASELINE['main.js']!.replace("const admin = () => import('./admin.js');", "import * as admin from './admin.js';") },
};
