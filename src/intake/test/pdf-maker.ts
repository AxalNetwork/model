/** Small PDFs that say exactly what a test needs. Everything in them is invented. */
export type Over = { catalog?: string; page?: string; resources?: string; font?: string; extra?: string; tail?: string; xref?: boolean };
export const HELVETICA = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>';
export const stream = (id: number, dict: string, body: string): string => `${id} 0 obj<<${dict}/Length ${body.length}>>stream\n${body}\nendstream endobj\n`;
export const say = (s: string, x = 50, y = 700, size = 10): string => `BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET `;

const row = (at: number) => `${String(at).padStart(10, '0')} 00000 n \n`;
/** Offsets of the last definition of each object after `from`. */
export function offsets(text: string, from = 0): Map<number, number> {
  const out = new Map<number, number>(), re = /(?:^|\n)(\d+) 0 obj/g;
  re.lastIndex = from;
  for (let m = re.exec(text); m; m = re.exec(text)) out.set(Number(m[1]), m.index + (m[0]![0] === '\n' ? 1 : 0));
  return out;
}
export const table = (text: string, from: number, prev?: number, edit: (o: Map<number, number>) => void = () => {}): string => {
  const o = offsets(text, from); edit(o);
  const parts = [...o].sort((a, b) => a[0] - b[0]).map(([id, at]) => `${id} 1\n${at < 0 ? '0000000000 00001 f \n' : row(at)}`).join('');
  return `${text}xref\n${parts}trailer<</Root 1 0 R/Size 100${prev === undefined ? '' : `/Prev ${prev}`}>>\nstartxref\n${text.length}\n%%EOF\n`;
};
/** One page for each content. With `xref`, the file has a cross-reference table, as every real one does. */
export function pdf(contents: string | string[], o: Over = {}): string {
  const all = Array.isArray(contents) ? contents : [contents], kid = (i: number) => 40 + 2 * i;
  const text = `%PDF-1.5\n1 0 obj<</Type/Catalog/Pages 2 0 R${o.catalog ?? ''}>>endobj\n2 0 obj<</Type/Pages/Kids[${all.map((_, i) => `${kid(i)} 0 R`).join(' ')}]/Count ${all.length}/MediaBox[0 0 600 800]>>endobj\n5 0 obj${o.font ?? HELVETICA}endobj\n${all.map((c, i) => `${kid(i)} 0 obj<</Type/Page/Parent 2 0 R/Contents ${kid(i) + 1} 0 R/Resources<</Font<</F1 5 0 R>>${o.resources ?? ''}>>${o.page ?? ''}>>endobj\n${stream(kid(i) + 1, '', c)}`).join('')}${o.extra ?? ''}`;
  return (o.xref ? table(text, 0) : `${text}trailer<</Root 1 0 R>>\n`) + (o.tail ?? '');
}
/** An update as a program appends it: new objects, and a table that names the one before. */
export const update = (base: string, objects: string, edit?: (o: Map<number, number>) => void): string => table(base + objects, base.length - 1, Number(/startxref\n(\d+)\n%%EOF\n$/.exec(base)?.[1] ?? 0), edit);
export const bytes = (s: string): Buffer => Buffer.from(s, 'latin1');
