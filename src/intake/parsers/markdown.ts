import { HeadingTrail, type Block, type Parsed } from './types.ts';

/** Paragraphs, lists, tables and fences as line-addressed blocks. The text is the source lines without their comments. */
export function parseMarkdown(text: string): Parsed {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const blocks: Block[] = [], warnings: string[] = [], trail = new HeadingTrail();
  let from = -1;
  const flush = (to: number) => {
    if (from >= 0) blocks.push({ text: lines.slice(from, to).join('\n'), heading: trail.path, locator: { kind: 'lines', start: from + 1, end: to } });
    from = -1;
  };
  let fence: string | null = null, comment = false;
  /** A reader never sees a comment, so it is not evidence. Inside a code span it is shown, so it stays. */
  const visible = (l: string): string => {
    let out = '';
    for (let at = 0; ;) {
      if (comment) { const end = l.indexOf('-->', at); if (end < 0) return out.trimEnd(); comment = false; at = end + 3; }
      const m = /`+|<!--/g;
      m.lastIndex = at;
      let open = -1;
      for (let x = m.exec(l); x; x = m.exec(l)) {
        if (x[0] === '<!--') { open = x.index; break; }
        const close = l.indexOf(x[0], m.lastIndex);
        if (close >= 0) m.lastIndex = close + x[0].length;
      }
      if (open < 0) return out + l.slice(at);
      out += l.slice(at, open); comment = true; at = open + 4;
      if (!warnings.includes('comment_dropped')) warnings.push('comment_dropped');
    }
  };
  for (let i = 0; i < lines.length; i++) {
    if (!fence) lines[i] = visible(lines[i]!);
    const l = lines[i]!;
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !f[2]!.trim()) { fence = null; flush(i + 1); } continue; }
    if (f) { flush(i); fence = f[1]!; from = i; continue; }
    const h = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/.exec(l);
    if (h) { flush(i); trail.enter(h[1]!.length, h[2] ?? ''); continue; }
    if (!l.trim()) { flush(i); continue; }
    if (from < 0) from = i;
  }
  if (fence) warnings.push('unclosed_fence');
  if (comment) warnings.push('unclosed_comment');
  flush(lines.length);
  return { blocks, warnings };
}
