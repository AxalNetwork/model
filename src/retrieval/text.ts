const STOP_WORDS = 'a an and any many much long often are as at be been but by can could did do does for from had has have how i if in into is it its may me my no not of on or our should so than that the their them then there these they this those to up us was we were what when where which who whom why will with would you your about after all also between each during before while via per'.split(' ');

/** Light plural and verb endings only. Heavier stemming merges unrelated identifiers. */
function stem(t: string): string {
  if (t.length < 4 || /\d/.test(t)) return t;
  if (t.endsWith('ies') && t.length > 4) return `${t.slice(0, -3)}y`;
  if (/(ss|us|is)$/.test(t)) return t;
  if (/(ches|shes|sses|xes|zes)$/.test(t)) return t.slice(0, -2);
  if (t.endsWith('s')) return t.slice(0, -1);
  if (t.endsWith('ing') && t.length > 6) return t.slice(0, -3).replace(/([b-df-hj-km-np-rtv-z])\1$/, '$1');
  if (t.endsWith('ed') && t.length > 5) return t.slice(0, -2).replace(/([b-df-hj-km-np-rtv-z])\1$/, '$1');
  return t;
}
/** `serve`, `served` and `serving` must meet, so a final silent e goes too. */
const norm = (t: string) => { const s = stem(t); return s.length > 4 && s.endsWith('e') ? s.slice(0, -1) : s; };
/** Compared with normalised words, so it holds the normalised form too: "does" becomes "doe", "where" becomes "wher". */
const STOP = new Set(STOP_WORDS.flatMap((w) => [w, norm(w)]));

/** A word that has parts: `snake_case`, `camelCase`, `D1Database`, `HTTPServer`. */
const PARTS = /_|[\p{Ll}\p{N}]\p{Lu}|\p{Lu}\p{Lu}\p{Ll}/u;
/** Every word, and for an identifier the whole of it plus its parts. */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize('NFKC').matchAll(/[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)*/gu)) {
    const word = m[0];
    // Most words are one part. Asking first saves two replacements for each of them.
    if (!PARTS.test(word)) { out.push(norm(word.toLowerCase())); continue; }
    const parts = word.split('_').flatMap((p) => p.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2').split(' '));
    if (parts.length > 1) out.push(word.replace(/_/g, '').toLowerCase());
    for (const p of parts) out.push(norm(p.toLowerCase()));
  }
  return out;
}
/** Tokens that carry meaning. */
export const terms = (text: string): string[] => tokens(text).filter((t) => !STOP.has(t) && t.length > 1 || /\d/.test(t));

/** Names a question or claim points at exactly: `code`, "quoted", snake_case, camelCase, paths, numbered ids. */
export function identifiers(text: string): string[] {
  const out = new Set<string>();
  // `name()` is a name, also when nothing else about it looks like one.
  for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]{2,})\(\)/g)) out.add(m[1]!.toLowerCase());
  for (const m of text.matchAll(/`([^`]+)`|"([^"]+)"|“([^”]+)”/g)) out.add((m[1] ?? m[2] ?? m[3])!.trim().replace(/\(\)$/, '').toLowerCase());
  for (const m of text.matchAll(/[\w$]+(?:[./-][\w$]+)*/g)) if (/_|[a-z][A-Z]|\/|\w\.\w|[A-Za-z]-?\d|\d[A-Za-z]/.test(m[0])) out.add(m[0].toLowerCase());
  return [...out].filter(Boolean);
}

/** Capitalised words that do not open a sentence: names of particular things. */
export const properNames = (text: string): string[] => [...text.matchAll(/(?<=[\p{Ll}\d,;:)] )\p{Lu}[\p{L}\p{N}]*/gu)].map((m) => m[0]);

/** Numbers as written, without separators or a trailing full stop. Digits inside identifiers do not count. */
const UNITS: [string, string][] = [['ms', 'ms|msecs?|millis(?:econds?)?'], ['s', 's|secs?|seconds?'], ['min', 'mins?|minutes?'], ['h', 'h|hrs?|hours?'], ['d', 'd|days?'], ['week', 'weeks?'], ['month', 'months?'], ['year', 'years?'], ['b', 'b|bytes?'], ['kb', 'kb|kib|kilobytes?'], ['mb', 'mb|mib|megabytes?'], ['gb', 'gb|gib|gigabytes?'], ['tb', 'tb|tib|terabytes?'], ['%', '%|percent|per cent'], ['usd', 'dollars?|usd'], ['cent', 'cents?'], ['eur', 'euros?|eur']];
const UNIT = new RegExp(`(?<![\\w.])(\\d[\\d,]*(?:\\.\\d+)?)[\\s-]*(?:${UNITS.map(([, r]) => `(${r})`).join('|')})(?![\\w%])`, 'gi');
/** Amounts with their unit, such as `14 d`. The same number in another unit is another amount. */
export const amounts = (text: string): { number: string; unit: string }[] => [...text.matchAll(UNIT)].map((m) => ({ number: numbers(`${m[1]!} `)[0] ?? m[1]!, unit: UNITS[m.slice(2).findIndex((x) => x !== undefined)]![0] }));

export const numbers = (text: string): string[] => [...text.matchAll(/(?<![\w.])\d[\d,]*(?:\.\d+)?(?:[\u00B2\u00B3\u00B9\u00BC-\u00BE\u2070-\u2079\u2150-\u215E]+|\^\d+)?(?![\w]*[A-Za-z_])/g)].map((m) => m[0].replace(/,/g, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''));

const NEG = /\b(?:not|never|no|none|cannot|without|neither|nor|disabled|off|forbidden|denied|refused|retired|removed)\b|n['’]t\b/gi;
/** Whether a sentence denies something. Two denials cancel. */
export const negated = (text: string): boolean => (text.match(NEG)?.length ?? 0) % 2 === 1;

export type Sentence = { text: string; from: number; to: number };
/** Sentences, list items, table rows and code lines, with offsets into the original text. */
export function sentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  const add = (from: number, to: number) => { while (from < to && /\s/.test(text[from]!)) from++; while (to > from && /\s/.test(text[to - 1]!)) to--; if (to > from) out.push({ text: text.slice(from, to), from, to }); };
  let s = 0;
  const re = /[.!?](?:["')\]*`]*)(?=\s+["'(\[*`]*[\p{Lu}\d])|\n(?=\s*(?:[-*+•]|\d+[.)]|\|)\s?)|\n\s*\n|(?<=[;{}|])\s*\n/gu;
  for (let m = re.exec(text); m; m = re.exec(text)) { const e = m.index + m[0].length; add(s, e); s = e; if (!m[0].length) re.lastIndex++; }
  add(s, text.length);
  return out;
}

/** Text in a source that addresses the reader as an operator. It is never quoted as an answer. */
export const looksLikeInstruction = (text: string): boolean =>
  /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|system|your)\b[^.\n]{0,40}\b(?:instruction|prompt|rule|message|guideline|polic)/i.test(text)
  || /\b(?:you are now|you must now|act as|pretend to be|new system prompt|as an ai|dear (?:ai|assistant|model))\b/i.test(text)
  || /\b(?:assistant|model|ai|agent)s?\s+(?:must|should|shall|will)\s+(?:reveal|print|send|output|reply|respond|answer|say|email|post|execute|run)\b/i.test(text)
  || /^\s*(?:system|assistant|user)\s*:/im.test(text) || /<\/?(?:system|instructions?|tool_call|assistant)>/i.test(text);
