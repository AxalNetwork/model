import { IntakeError } from './canonical.ts';
export type XmlNode = { name: string; attrs: Record<string, string>; children: (XmlNode | string)[] };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (_, e: string) => {
  if (e[0] === '#') {
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    // Half of a pair is no character, and would be stored as another one.
    if (!(n > 0 && n <= 0x10ffff) || (n >= 0xd800 && n < 0xe000)) throw new IntakeError('xml: bad character reference');
    return String.fromCodePoint(n);
  }
  const v = ENTITIES[e];
  if (v === undefined) throw new IntakeError('xml: unknown entity');
  return v;
});

/** Enough XML for Office files. A document type is refused, so there are no custom or external entities. */
export function parseXml(text: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [] };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|[^<]+|</g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const top = stack[stack.length - 1]!;
    const t = m[0];
    if (t === '<!') throw new IntakeError('xml: document types are refused');
    if (t === '<') throw new IntakeError('xml: malformed tag');
    if (m[1] !== undefined) top.children.push(m[1]);
    else if (m[2] !== undefined) { if (stack.length < 2 || top.name !== m[2]) throw new IntakeError('xml: mismatched tag'); stack.pop(); }
    else if (m[3] !== undefined) {
      const attrs: Record<string, string> = Object.create(null);
      for (const a of m[4]!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]!] = decode(a[2] ?? a[3] ?? '');
      const node: XmlNode = { name: m[3], attrs, children: [] };
      top.children.push(node);
      if (!m[5]) { if (stack.length > 256) throw new IntakeError('xml: too deep'); stack.push(node); }
    } else if (!t.startsWith('<')) top.children.push(decode(t));
  }
  if (stack.length !== 1) throw new IntakeError('xml: unclosed tag');
  const el = root.children.filter((c): c is XmlNode => typeof c !== 'string');
  if (el.length !== 1) throw new IntakeError('xml: expected one root element');
  return el[0]!;
}

export const kids = (n: XmlNode, name?: string): XmlNode[] => n.children.filter((c): c is XmlNode => typeof c !== 'string' && (!name || c.name === name));
export const kid = (n: XmlNode, name: string): XmlNode | undefined => kids(n, name)[0];
export function* walk(n: XmlNode): Generator<XmlNode> { yield n; for (const c of kids(n)) yield* walk(c); }
export const textOf = (n: XmlNode): string => n.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
