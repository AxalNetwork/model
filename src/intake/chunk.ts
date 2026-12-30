import { deriveId, sha256 } from './canonical.ts';
import type { Block, Locator } from './parsers/types.ts';

export type Chunk = { id: string; ord: number; text: string; heading: string[]; locator: Locator; digest: string };
export const TARGET_CHARS = 1200, MAX_CHARS = 2400;
/** A longer header row is a row of text, and would weigh more than the passage it stands above. */
const MAX_COLUMNS = 400;

function join(a: Locator, b: Locator): Locator | null {
  if (a.kind === 'page' && b.kind === 'page') return a.page === b.page ? a : null;
  if (a.kind === 'section' && b.kind === 'section') {
    return { ...a, end: b.end, ...(b.rows ? { rows: { from: a.rows?.from ?? b.rows.from, to: b.rows.to } } : {}) };
  }
  if (a.kind === 'lines' && b.kind === 'lines') return { ...a, end: b.end };
  if (a.kind === 'range' && b.kind === 'range' && a.tab === b.tab) {
    const m = /^A(\d+):/.exec(a.range), n = /^A(\d+):([A-Z]+)(\d+)$/.exec(b.range), c = /:([A-Z]+)\d+$/.exec(a.range);
    if (m && n && c) return { ...a, range: `A${m[1]}:${c[1]!.length > n[2]!.length || (c[1]!.length === n[2]!.length && c[1]! > n[2]!) ? c[1] : n[2]}${n[3]}` };
  }
  return null;
}

/** The header row of a Markdown table, or nothing if the block is not one. */
function columnsOf(b: Block): string | undefined {
  if (b.locator.kind !== 'lines') return b.columns;
  const [head = '', rule = ''] = b.text.split('\n', 2);
  return head.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(rule) && rule.includes('|') ? head.trim() : undefined;
}

/** Splits an oversized block. Line-addressed text splits between lines, so its line numbers stay exact. */
function split(b: Block): Block[] {
  if (b.text.length <= MAX_CHARS) return [b];
  const byLine = b.locator.kind === 'lines';
  const parts = byLine ? b.text.split('\n').map((l) => `${l}\n`) : b.text.split(/(?<=[.!?]\s)|(?<=\n)/);
  const out: Block[] = [];
  let cur = '', line = b.locator.kind === 'lines' ? b.locator.start : 0, from = line;
  const push = () => { if (cur.trim()) out.push({ ...b, text: cur.replace(/\n$/, ''), locator: byLine ? { kind: 'lines', start: from, end: line - 1 } : b.locator }); cur = ''; from = line; };
  for (const p of parts) {
    if (cur && cur.length + p.length > TARGET_CHARS) push();
    // One very long line or sentence is cut by length; every piece keeps the locator of the whole.
    // Its own heading array keeps a piece from being merged with a neighbour, which would hide the cut.
    if (p.length > MAX_CHARS) {
      line += byLine ? 1 : 0;
      for (let start = 0; start < p.length;) {
        let end = Math.min(start + TARGET_CHARS, p.length);
        // A cut between a surrogate pair would turn valid source text into invalid canonical input.
        if (end < p.length && /[\uD800-\uDBFF]/.test(p[end - 1]!) && /[\uDC00-\uDFFF]/.test(p[end]!)) end--;
        cur = p.slice(start, end);
        out.push({ text: cur.replace(/\n$/, ''), heading: [...b.heading], locator: byLine ? { kind: 'lines', start: line - 1, end: line - 1 } : b.locator });
        start = end;
      }
      cur = ''; from = line; continue;
    }
    cur += p; line += byLine ? 1 : 0;
  }
  push();
  const columns = columnsOf(b), kept = out.filter((x) => x.text.trim());
  return columns ? kept.map((x, i) => (i ? { ...x, columns } : x)) : kept;
}

/** Merges neighbours under one heading up to the target size. A chunk never crosses a heading, page or tab. One that begins inside a table names its columns in its heading. */
export function chunkBlocks(blocks: Block[], identity: { sourceKey: string; revision: string }): Chunk[] {
  const merged: Block[] = [];
  for (const b of blocks.flatMap(split)) {
    const last = merged.at(-1);
    const at = last && last.heading === b.heading && last.text.length + b.text.length + 2 <= TARGET_CHARS ? join(last.locator, b.locator) : null;
    if (last && at) {
      // Line-addressed chunks keep the blank lines between blocks, so line N of the chunk is line start+N of the file.
      const gap = last.locator.kind === 'lines' && b.locator.kind === 'lines' ? '\n'.repeat(Math.max(1, b.locator.start - last.locator.end)) : '\n\n';
      merged[merged.length - 1] = { text: last.text + gap + b.text, heading: b.heading, locator: at, ...(last.columns ? { columns: last.columns } : {}) };
    } else merged.push(b);
  }
  return merged.map((b, ord) => {
    const digest = sha256(b.text);
    return { id: deriveId('chk', identity, ord, b.locator, digest), ord, text: b.text, heading: b.columns && b.columns.length <= MAX_COLUMNS ? [...b.heading, b.columns] : b.heading, locator: b.locator, digest };
  });
}
