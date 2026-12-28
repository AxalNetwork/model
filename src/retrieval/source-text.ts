/**
 * What kind of text each part of a quotation is. A comment is written in sentences and is read like a document. A line that runs is compared by its
 * words, names and values. A message in quotation marks, and code that was commented out, prove nothing about what a program does.
 * This is only for comparing. The quotation that is stored and shown stays as it is.
 */
export type SourceText = {
  /** Sentences from prose and comments, without comment marks. */
  statements: string;
  /** Lines that run, without their comments and without messages. `note` is a comment on the same line. */
  code: { text: string; note: string }[];
  /** Sentences that stand in string literals. */
  messages: string[];
  /** Code inside comments. */
  disabled: string[];
};
const LITERAL = /(?<![\p{L}\p{N}])(["'`])((?:\\.|(?!\1).)*)\1/gu;
/** Words that hold a sentence together. Four words in a row with one of these are language and not code. */
const JOINS = new Set('a an the of is are was were be may must can will should by to only not no for when if in on at with from after before until unless and or its it they who which that this has have'.split(' '));
const blank = (t: string) => t.replace(LITERAL, ' "" ');
function isLanguage(t: string): boolean {
  if (/^\s*(?:create|select|insert|alter|drop|update)\b.*\b(?:table|from|into|set|index|exists)\b/.test(t)) return false;
  let run = 0, joined = false;
  for (const [i, w] of blank(t).trim().split(/\s+/).entries()) {
    const m = /^["'(]*([\p{L}][\p{L}'’-]*|\d+)[)"']*[,.;:!?]*$/u.exec(w);
    if (!m) { run = 0; joined = false; continue; }
    run++; joined ||= JOINS.has(run === 1 || i === 0 ? m[1]!.toLowerCase() : m[1]!);
    if (run >= 4 && joined) return true;
  }
  return false;
}
const SHAPE = /[{}]\s*;?\s*$|^\s*(?:const|let|var|export|import|return|throw|await|yield|break|continue|function|class|def|if ?\(|#\w|@\w)|\w\s*(?:=|:=|=>)\s*\S|^\s*["']?[\w.-]*[a-z][A-Z_][\w.-]*["']?\s*:\s*\S|\w\(/;
/** A semicolon alone does not make code, because sentences end with one too. */
const runs = (t: string) => SHAPE.test(t) || (/;\s*$/.test(t) && (/[=()[\]<>{}]|\w\.\w|::|->/.test(blank(t)) || t.trim().split(/\s+/).length <= 2));
/** Lines of code and settings have no grammar to go by. */
export const isCode = (text: string): boolean => text.split('\n').some((l) => { const c = cut(l); return c.code.trim() !== '' && runs(c.code) && !isLanguage(c.code); });

/** Where a comment begins on this line, outside of string literals. */
function cut(line: string): { code: string; note: string | null; block: boolean } {
  const plain = line.replace(LITERAL, (m) => '"'.repeat(m.length));
  const m = /(?<![:\w/])\/\/+|\/\*+|(?<=^\s*)(?:#(?=\s|$)|--(?=\s))|<!--/.exec(plain) ?? (runs(line) ? /(?<=\s)(?:#|--)(?=\s)/.exec(plain) : null);
  return m ? { code: line.slice(0, m.index), note: line.slice(m.index + m[0].length), block: m[0].startsWith('/*') || m[0] === '<!--' } : { code: line, note: null, block: false };
}
const END = /\*+\/|-->/;

export function sourceText(text: string): SourceText {
  const out: SourceText = { statements: '', code: [], messages: [], disabled: [] }, lines: string[] = [];
  // A comment and the text beside it are two texts, so a sentence of one never runs on into the other.
  let last: 'text' | 'note' | null = null;
  const add = (t: string, kind: 'text' | 'note') => { if (last && last !== kind) lines.push(''); last = kind; lines.push(t); };
  const note = (t: string) => { const s = t.replace(/^\s*\*+(?=\s|$)/, '').trim(); if (!s) { lines.push(''); return ''; } if (runs(s) && !isLanguage(s)) { out.disabled.push(s); lines.push(''); return ''; } add(s, 'note'); return s; };
  // A quotation can begin in the middle of a comment.
  const end = text.search(END), start = text.search(/\/\*|<!--/);
  let block = end >= 0 && (start < 0 || end < start);
  for (const line of text.split('\n')) {
    let rest = line;
    if (block) {
      const e = END.exec(rest);
      if (!e) { note(rest); continue; }
      note(rest.slice(0, e.index)); rest = rest.slice(e.index + e[0].length); block = false;
      if (!rest.trim()) { lines.push(''); continue; }
    }
    const c = cut(rest);
    let said = c.note, after = '';
    if (said !== null && c.block) { const e = END.exec(said); if (e) { after = said.slice(e.index + e[0].length); said = said.slice(0, e.index); } else block = true; }
    const own = `${c.code}${after}`;
    if (own.trim() && runs(own) && !isLanguage(own)) {
      for (const m of own.matchAll(LITERAL)) if (isLanguage(m[2]!)) out.messages.push(m[2]!);
      lines.push('');
      out.code.push({ text: own.replace(LITERAL, (m, _q: string, inner: string) => (isLanguage(inner) ? '""' : m)), note: said === null ? '' : note(said) });
      lines.push('');
    } else {
      if (own.trim()) add(own, 'text');
      if (said !== null) note(said);
      if (!own.trim() && said === null) lines.push('');
    }
  }
  out.statements = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}
