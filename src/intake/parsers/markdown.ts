import { HeadingTrail, type Block, type Parsed } from './types.ts';

/** Paragraphs, lists, tables and fences as line-addressed blocks. The text is exactly the source lines. */
export function parseMarkdown(text: string): Parsed {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const blocks: Block[] = [], warnings: string[] = [], trail = new HeadingTrail();
  let from = -1;
  const flush = (to: number) => {
    if (from >= 0) blocks.push({ text: lines.slice(from, to).join('\n'), heading: trail.path, locator: { kind: 'lines', start: from + 1, end: to } });
    from = -1;
  };
  let fence: string | null = null, comment = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (comment) { if (l.includes('-->')) comment = false; continue; }
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !f[2]!.trim()) { fence = null; flush(i + 1); } continue; }
    if (f) { flush(i); fence = f[1]!; from = i; continue; }
    // A reader never sees a comment, so it is not evidence.
    if (/^\s*<!--/.test(l)) { flush(i); if (!warnings.includes('comment_dropped')) warnings.push('comment_dropped'); if (!l.includes('-->')) comment = true; continue; }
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
