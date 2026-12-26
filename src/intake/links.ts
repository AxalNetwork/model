import { byText } from './canonical.ts';
import type { Content } from './content.ts';
import { canonicalLocator } from './locator.ts';
import type { Parsed } from './parsers/types.ts';
import { readZip } from './zip.ts';

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`|\\^{}]+/g;

/**
 * Sources that a document points at, in one spelling each. They are never opened. A link says what an author relied on,
 * so a link to something withdrawn or unreviewed is worth a look. A link inside a PDF that is not also visible text is not found.
 */
export function linksOf(c: Content, parsed: Parsed): string[] {
  const raw: string[] = parsed.blocks.flatMap((b) => b.text.match(URL_IN_TEXT) ?? []);
  if (c.body instanceof Uint8Array) {
    if (c.mimeType.endsWith('wordprocessingml.document')) for (const x of readZip(c.body, (n) => n === 'word/_rels/document.xml.rels').values()) raw.push(...[...x.toString('utf8').matchAll(/<Relationship\b[^>]*>/g)].filter(([t]) => /TargetMode="External"/.test(t)).flatMap(([t]) => /\bTarget="([^"]+)"/.exec(t)?.[1]?.replace(/&amp;/g, '&') ?? []));
  } else (function walk(v: unknown): void {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if ((k === 'url' || k === 'uri') && typeof x === 'string') raw.push(x); else walk(x); }
  })(c.body);
  return [...new Set(raw.flatMap((u) => canonicalLocator(u.replace(/[.,;:!?)\]]+$/, '')) ?? []))].sort(byText);
}
