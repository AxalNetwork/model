import { chunkBlocks, sha256, type Chunk, parseMarkdown, type Block } from '../intake/index.ts';
import { RetrievalError } from './error.ts';
import { execFileSync } from 'node:child_process';
import type { SourceInput } from './store.ts';
import { structureBlocks } from './structure.ts';

const SHA = /^[0-9a-f]{40}$/;

/** `structure` cuts along each language's own parts. `declarations` is the earlier rule, kept so that the two can be compared. */
export type Chunking = 'structure' | 'declarations';
export type CodeOptions = { rightsKey: string; scope: string; observedAt: string; chunking?: Chunking };
const source = (path: string, commit: string, text: string, chunks: Chunk[], o: CodeOptions): SourceInput =>
  ({ rightsKey: o.rightsKey, sourceId: path, lane: 'code', scope: o.scope, revision: commit, contentDigest: sha256(text), title: path, reliability: 90, observedAt: o.observedAt, chunks });

/** Splits code at top-level declarations. Joining short neighbours was tried and lowered recall. */
export function codeBlocks(text: string): Block[] {
  const lines = text.split(/\r?\n/), blocks: Block[] = [];
  let from = 0, name = '';
  const flush = (to: number) => { let a = from, b = to; while (a < b && !lines[a]!.trim()) a++; while (b > a && !lines[b - 1]!.trim()) b--; if (b > a) blocks.push({ text: lines.slice(a, b).join('\n'), heading: name ? [name] : [], locator: { kind: 'lines', start: a + 1, end: b } }); from = to; };
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|interface|type|enum|def)\s+([\w$]+)|^\[+([\w.-]+)\]+|^(?:app|router)\.(\w+)\(/.exec(lines[i]!);
    if (!m) continue;
    let start = i; // A comment directly above belongs to the declaration.
    while (start > from && /^\s*(?:\/\/|\/?\*|#|@)/.test(lines[start - 1]!)) start--;
    flush(start); name = m[1] ?? m[2] ?? m[3] ?? '';
  }
  flush(lines.length);
  return blocks;
}

/** Reads named files from a local Git object store at one full commit. The working tree is never consulted. */
export function sourcesFromGit(repo: string, commit: string, paths: string[], o: CodeOptions): SourceInput[] {
  if (!SHA.test(commit)) throw new RetrievalError('a full commit id is required');
  if (paths.some((p) => /[\n\0]/.test(p) || p.split('/').includes('..'))) throw new RetrievalError('bad path');
  const out = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input: paths.map((p) => `${commit}:${p}\n`).join(''), maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'ignore'] });
  let at = 0;
  return paths.map((path) => {
    const eol = out.indexOf(10, at), head = /^[0-9a-f]{40} blob (\d+)$/.exec(out.toString('utf8', at, eol));
    if (!head) throw new RetrievalError('a requested file does not exist at this commit');
    const end = eol + 1 + Number(head[1]), text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(out.subarray(eol + 1, end));
    at = end + 1;
    const blocks = /\.mdx?$/.test(path) ? parseMarkdown(text).blocks : (o.chunking !== 'declarations' && structureBlocks(path, text)) || codeBlocks(text);
    return source(path, commit, text, chunkBlocks(blocks, { sourceKey: path, revision: commit }), o);
  });
}
