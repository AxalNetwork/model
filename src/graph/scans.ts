/**
 * Tests that list a directory and read whatever is in it. No import and no path
 * names the file, so the graph has no edge for it. This reads the text of the
 * test: a call that lists files, and the literal paths beside it that are
 * directories at this commit. Nothing is run, and a computed path stays unknown.
 */
import { SOURCE_REF_SCHEMA, type Manifest, type ReadOnlyGit, type SourceRef } from '../mirror/index.ts';

export type SourceReader = Pick<ReadOnlyGit, 'readBlobs'>;

export interface DirectoryScan { test: string; /** Ends with `/`. */ directory: string; ref: SourceRef }
export interface DirectoryScans { commit: string; scans: DirectoryScan[]; /** Tests that list files of a directory that no literal names. */ unknown: SourceRef[] }

const LISTS = /\b(?:readdir(?:Sync)?|opendir(?:Sync)?|glob(?:Sync)?)\s*\(/;
const LITERAL = /(['"`])((?:\.{0,2}\/)?[\w@.()-]+(?:\/[\w@.()[\]-]+)*\/?|\.{1,2}\/)\1/g;

const clean = (path: string): string | null => {
  const out: string[] = [];
  for (const part of path.split('/')) { if (part === '' || part === '.') continue; if (part === '..') { if (!out.length) return null; out.pop(); } else out.push(part); }
  return out.length ? `${out.join('/')}/` : null;
};

export async function directoryScans(manifest: Manifest, source: SourceReader): Promise<DirectoryScans> {
  const directories = new Set<string>();
  for (const entry of manifest.entries) for (let at = entry.path.indexOf('/'); at >= 0; at = entry.path.indexOf('/', at + 1)) directories.add(entry.path.slice(0, at + 1));
  const tests = manifest.entries.filter((entry) => entry.role === 'test' && entry.exclusion === null && /\.[cm]?[jt]sx?$/.test(entry.path));
  const texts = new Map<string, string>();
  await source.readBlobs([...new Set(tests.map((entry) => entry.blob))], (id, content) => { const text = content.toString('utf8'); if (LISTS.test(text)) texts.set(id, text); });
  const out: DirectoryScans = { commit: manifest.commit, scans: [], unknown: [] };
  for (const entry of tests) {
    const text = texts.get(entry.blob);
    if (text === undefined) continue;
    const home = entry.path.slice(0, entry.path.lastIndexOf('/') + 1);
    const refAt = (index: number, length: number): SourceRef => {
      const line = text.slice(0, index).split('\n').length;
      const startByte = Buffer.byteLength(text.slice(0, index));
      return { schemaVersion: SOURCE_REF_SCHEMA, repository: manifest.repository, commit: manifest.commit, path: entry.path, blob: entry.blob, startLine: line, endLine: line, startByte, endByte: startByte + length };
    };
    const found = new Map<string, SourceRef>();
    // Two passes: `join(SRC, 'services/x')` is under a directory that another literal of the same file names.
    for (let pass = 0; pass < 2; pass += 1) for (const match of text.matchAll(LITERAL)) {
      const raw = match[2]!;
      if (!raw.includes('/') && pass === 0 && !/^\s*[,)]/.test(text.slice(match.index + match[0].length))) continue;
      const bases = /^\.{1,2}\//.test(raw) ? [home] : ['', ...home.split('/').slice(0, -1).map((_, i, all) => `${all.slice(0, all.length - i).join('/')}/`), ...(pass ? [...found.keys()] : [])];
      const hit = bases.map((base) => clean(base + raw)).find((path) => path !== null && directories.has(path));
      // A test names its own directory to find its fixtures. That says nothing about source.
      if (hit && !found.has(hit) && hit !== home && !home.startsWith(hit)) found.set(hit, refAt(match.index, Buffer.byteLength(match[0])));
    }
    // `src/` beside `src/pages/` is where the test starts to join paths. Both are kept: which one it lists is not known.
    if (!found.size) { const call = LISTS.exec(text)!; out.unknown.push(refAt(call.index, call[0].length)); }
    for (const [directory, ref] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) out.scans.push({ test: entry.path, directory, ref });
  }
  return out;
}
