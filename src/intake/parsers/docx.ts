import { IntakeError } from '../canonical.ts';
import { kid, kids, parseXml, walk, type XmlNode } from '../xml.ts';
import { readZip } from '../zip.ts';
import { HeadingTrail, type Block, type Parsed } from './types.ts';

const TRACKED = new Set(['w:ins', 'w:del', 'w:moveFrom', 'w:moveTo', 'w:rPrChange', 'w:pPrChange']);
const on = (n: XmlNode | undefined) => !!n && !['0', 'false', 'none'].includes(n.attrs['w:val'] ?? '');

export function parseDocx(bytes: Uint8Array): Parsed {
  const z = readZip(bytes, (n) => /^word\/(document|styles|footnotes|endnotes)\.xml$/.test(n));
  const doc = z.get('word/document.xml');
  if (!doc) throw new IntakeError('docx: no document part');
  const root = parseXml(doc.toString('utf8').replace(/^\uFEFF/, ''));
  const body = kid(root, 'w:body');
  if (!body) throw new IntakeError('docx: no body');
  // Which wording is approved is undecided while changes are pending, so the file is refused.
  for (const n of walk(body)) if (TRACKED.has(n.name)) throw new IntakeError('docx: unresolved tracked changes');

  const level = new Map<string, number>();
  const styles = z.get('word/styles.xml');
  if (styles) for (const s of kids(parseXml(styles.toString('utf8').replace(/^\uFEFF/, '')), 'w:style')) {
    const id = s.attrs['w:styleId'], name = kid(s, 'w:name')?.attrs['w:val'] ?? '';
    const ppr = kid(s, 'w:pPr'), outline = ppr && kid(ppr, 'w:outlineLvl')?.attrs['w:val'];
    const n = /^heading (\d)$/i.exec(name)?.[1] ?? (outline !== undefined && Number(outline) < 9 ? Number(outline) + 1 : /^title$/i.test(name) ? 1 : undefined);
    if (id && n !== undefined) level.set(id, Number(n));
  }

  const warnings = new Set<string>();
  for (const p of ['footnotes', 'endnotes']) {
    const f = z.get(`word/${p}.xml`);
    if (f && /<w:t[ >]/.test(f.toString('utf8'))) warnings.add(`${p}_not_indexed`);
  }
  const text = (n: XmlNode): string => {
    if (n.name === 'w:r') {
      const pr = kid(n, 'w:rPr');
      if (pr && (on(kid(pr, 'w:vanish')) || on(kid(pr, 'w:webHidden')))) { warnings.add('hidden_text_dropped'); return ''; }
    }
    if (n.name === 'w:t') return n.children.filter((c) => typeof c === 'string').join('');
    if (n.name === 'w:tab') return '\t';
    if (n.name === 'w:br' || n.name === 'w:cr') return '\n';
    if (n.name === 'w:noBreakHyphen') return '-';
    if (n.name === 'mc:Fallback' || n.name === 'w:pPr' || n.name === 'w:rPr') return '';
    if (n.name === 'w:txbxContent') { warnings.add('text_box_not_indexed'); return ''; }
    return kids(n).map(text).join('');
  };

  const blocks: Block[] = [], trail = new HeadingTrail();
  let para = 0;
  const add = (t: string) => { para++; if (t.trim()) blocks.push({ text: t.trim(), heading: trail.path, locator: { kind: 'section', heading: trail.path.at(-1) ?? '', start: para, end: para } }); };
  const visit = (container: XmlNode) => {
    for (const n of kids(container)) {
      if (n.name === 'w:p') {
        const ppr = kid(n, 'w:pPr'), own = ppr && kid(ppr, 'w:outlineLvl')?.attrs['w:val'];
        const l = own !== undefined && Number(own) < 9 ? Number(own) + 1 : level.get((ppr && kid(ppr, 'w:pStyle')?.attrs['w:val']) ?? '');
        const t = text(n);
        if (l && t.trim()) { trail.enter(l, t.trim()); para = 0; } else add(t);
      } else if (n.name === 'w:tbl') {
        for (const r of kids(n, 'w:tr')) add(kids(r, 'w:tc').map((c) => [...walk(c)].filter((x) => x.name === 'w:p').map(text).join(' ').trim()).join(' | '));
      } else if (n.name === 'w:sdt') { const c = kid(n, 'w:sdtContent'); if (c) visit(c); }
    }
  };
  visit(body);
  return { blocks, warnings: [...warnings].sort() };
}
