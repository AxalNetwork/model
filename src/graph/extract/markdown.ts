/** Facts of Markdown: decision headings, the paths and decisions a document names, and what a decision supersedes. */
import { citations, emptyFacts, Positions, SymbolTable, type FileFacts } from '../facts.ts';

const HEADING = /^(#{1,6})\s+(?:~~)?\*{0,2}(D[1-9]\d{0,4})\b(?=[\s.:—–-]|$)/;
const PATH = /(?:^|[\s`("'[<])((?:\.{0,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|sql|md|jsonc?|toml|ya?ml|sh|css|html))(?=$|[\s`)"'\],.;:#>])/g;
const REPLACES = /\b(supersed(?:es|ing)|replac(?:es|ing)|revers(?:es|ing)|overrul(?:es|ing)|amend(?:s|ing))\s+(?:the\s+)?(?:decision\s+)?(D[1-9]\d{0,4})\b/gi;
const REPLACED = /\b(?:superseded|replaced|reversed|overruled|amended)\s+(?:in part\s+)?by\s+(?:decision\s+)?(D[1-9]\d{0,4})\b/gi;

export function extractMarkdown(text: string, decisionLog: boolean): FileFacts {
  const facts = emptyFacts();
  const positions = new Positions(text);
  const symbols = new SymbolTable();
  const lines = text.split('\n');
  const sections: { by: number; id: string; level: number; start: number; end: number }[] = [];
  let offset = 0;
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    const heading = !fenced && /^#{1,6}\s/.test(line) ? /^(#+)/.exec(line)![1]!.length : 0;
    if (heading) for (const section of sections) if (section.end < 0 && heading <= section.level) section.end = offset;
    const match = decisionLog && heading ? HEADING.exec(line) : null;
    if (match) {
      const by = symbols.add({ name: match[2]!, q: match[2]!, kind: 'decision', exported: true, span: positions.span(offset, offset + line.length) });
      sections.push({ by, id: match[2]!, level: heading, start: offset, end: -1 });
    }
    offset += line.length + 1;
  }
  for (const section of sections) {
    if (section.end < 0) section.end = text.length;
    let end = section.end;
    while (end > section.start && /\s/.test(text[end - 1]!)) end -= 1;
    symbols.list[section.by]!.span = positions.span(section.start, end);
  }
  // Sections come in order and nest only when a decision has a deeper decision heading.
  const inside = (at: number): { by: number; id: string } | null => {
    let found = null;
    for (const section of sections) { if (section.start > at) break; if (at < section.end) found = section; }
    return found;
  };
  const seen = new Set<string>();
  for (const match of text.matchAll(PATH)) {
    const by = inside(match.index)?.by ?? -1;
    const key = `${by}:${match[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const at = match.index + match[0].length - match[1]!.length;
    facts.paths.push({ text: match[1]!, by, span: positions.span(at, at + match[1]!.length) });
  }
  // Inline code can name a file the pattern above cannot: one with spaces, a dotfile, or one at the root.
  for (const match of text.matchAll(/`([^`\n]{2,200})`/g)) {
    const name = match[1]!;
    if (!/^(?:[^`*<>|"$]*\/)?(?:[\w@()[\]. -]*\.[A-Za-z][\w]{0,11}|\.\w[\w.-]*)$/.test(name) || /^\.\w+$/.test(name) && /^\.(?:ts|js|md|sql|py|tsx|jsx|css|mjs)$/.test(name) || / /.test(name) && !name.includes('/')) continue;
    const by = inside(match.index)?.by ?? -1;
    const key = `${by}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    facts.paths.push({ text: name, by, span: positions.span(match.index + 1, match.index + 1 + name.length) });
  }
  const relate = (from: string, to: string, at: number, length: number): void => { if (from !== to) facts.supersedes.push({ from, to, span: positions.span(at, at + length) }); };
  for (const match of text.matchAll(REPLACES)) { const section = inside(match.index); if (section) relate(section.id, match[2]!, match.index, match[0].length); }
  for (const match of text.matchAll(REPLACED)) { const section = inside(match.index); if (section) relate(match[1]!, section.id, match.index, match[0].length); }
  const cited = new Set<string>();
  citations(text, 0, positions, facts.cites, cited);
  facts.symbols = symbols.list;
  return facts;
}
