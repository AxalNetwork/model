import { kid, kids, type XmlNode } from './xml.ts';

/** Formats that a file names by number only. The currency ones follow the settings of a computer, so their sign is not known. */
const BUILT_IN: Record<number, string> = {
  9: '0%', 10: '0.00%', 14: 'yyyy-mm-dd', 15: 'yyyy-mm-dd', 16: 'yyyy-mm-dd', 17: 'yyyy-mm', 18: 'h:mm', 19: 'h:mm:ss', 20: 'h:mm', 21: 'h:mm:ss', 22: 'yyyy-mm-dd h:mm', 45: '[m]:ss', 46: '[h]:mm:ss', 47: '[m]:ss',
};
const UNKNOWN = (id: number) => (id >= 5 && id <= 8) || id === 42 || id === 44 || (id >= 27 && id <= 36) || (id >= 50 && id <= 58);

export type Look = { code: string; struck: boolean; /** The meaning of the format depends on where the file was made. */ unknown: boolean };
/** How each style of a workbook shows its cells. */
export function looksOf(styles: XmlNode): Look[] {
  const codes = new Map(kids(kid(styles, 'numFmts') ?? styles, 'numFmt').map((n) => [Number(n.attrs['numFmtId']), n.attrs['formatCode'] ?? '']));
  const on = (n: XmlNode | undefined) => !!n && !['0', 'false'].includes(n.attrs['val'] ?? '');
  const struck = kids(kid(styles, 'fonts') ?? styles, 'font').map((f) => on(kid(f, 'strike')));
  return kids(kid(styles, 'cellXfs') ?? styles, 'xf').map((x) => {
    const id = Number(x.attrs['numFmtId'] ?? 0), code = codes.get(id);
    return { code: code ?? BUILT_IN[id] ?? '', struck: struck[Number(x.attrs['fontId'] ?? 0)] ?? false, unknown: code === undefined && UNKNOWN(id) };
  });
}

type Section = { /** The code without its fixed texts and colours. */ rest: string; before: string; after: string; elapsed: boolean; /** Words between its digits, or a condition of its own. */ odd: boolean };
/** Cuts a format into its parts for positive, negative and zero values. */
function sections(code: string): Section[] {
  const out: Section[] = [{ rest: '', before: '', after: '', elapsed: false, odd: false }];
  for (const [t, quoted, escaped, , bracket] of code.matchAll(/"([^"]*)"|\\(.)|([_*]).|\[([^\]]*)\]|[\s\S]/g)) {
    const s = out.at(-1)!, fixed = (x: string) => { if (/[0#?]|General/i.test(s.rest)) s.after += x; else s.before += x; };
    if (quoted !== undefined || escaped !== undefined) fixed(quoted ?? escaped!);
    else if (/^[_*]./.test(t)) continue;
    else if (bracket !== undefined) { if (/^(?:h+|m+|s+)$/i.test(bracket)) { s.elapsed = true; s.rest += bracket; } else if (bracket[0] === '$') fixed(bracket.slice(1).split('-')[0]!); else if (/^[<>=]/.test(bracket)) for (const x of out) x.odd = true; }
    else if (t === ';') out.push({ rest: '', before: '', after: '', elapsed: false, odd: false });
    else if (/[$€£¥ ]/.test(t)) fixed(t);
    else { if (/[0#?]/.test(t) && /\p{L}/u.test(s.after)) s.odd = true; s.rest += t; }
  }
  return out;
}

const two = (n: number) => String(n).padStart(2, '0');
/** The date and time behind a number, in ISO form and no finer than the format shows. `null` if there is no such day. */
function moment(v: number, s: Section, from1904: boolean): string | null {
  const seconds = Math.round(v * 86_400), clock = (h: number, x: number) => `${two(h)}:${two(Math.floor(x / 60) % 60)}${x % 60 ? `:${two(x % 60)}` : ''}`;
  if (seconds < 0) return null;
  if (s.elapsed) return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
  const day = /d/i.test(s.rest), year = /y/i.test(s.rest), time = /[hs]/i.test(s.rest), date = day || year || !time;
  const at = clock(Math.floor((seconds % 86_400) / 3600), seconds % 86_400);
  if (!date) return at;
  // Excel counts a 29 February 1900 that never was.
  const n = Math.floor(seconds / 86_400) + (from1904 ? 1462 : 0);
  if (n < 1 || n === 60 || n > 2_958_465) return null;
  const iso = new Date(Date.UTC(1899, 11, n < 60 ? 31 : 30) + n * 86_400_000).toISOString().slice(0, 10);
  return `${day ? iso : /m/i.test(s.rest) ? iso.slice(0, 7) : iso.slice(0, 4)}${time ? ` ${at}` : ''}`;
}

const tidy = (n: number) => String(Number(n.toPrecision(15)));
/**
 * What a person sees in a cell that holds a number: a date, a share, an amount with its currency or unit. The number itself keeps all its digits, also
 * where the sheet rounds. `hidden` is a format that shows nothing. `unclear` means that the sign or the date is not known.
 */
export function asShown(raw: string, look: Look | undefined, from1904: boolean): { text: string; hidden?: true; unclear?: true } {
  const v = Number(raw);
  if (!raw.trim() || !Number.isFinite(v)) return { text: raw };
  const plain = /[.eE]/.test(raw) ? tidy(v) : raw;
  if (look?.unknown) return { text: plain, unclear: true };
  if (!look?.code) return { text: plain };
  const all = sections(look.code);
  // Which part applies is then up to a rule in the format. The bare number is right in any case.
  if (all.some((x) => x.odd)) return { text: plain, unclear: true };
  const s = (v < 0 && all[1]) || (v === 0 && all[2]) || all[0]!;
  if (!s.rest.trim() && !(s.before + s.after).trim()) return { text: '', hidden: true };
  const digits = /[0#?]|General/i.test(s.rest);
  if (!digits && /[dmyhs]/i.test(s.rest)) { const t = moment(v, s, from1904); return t === null ? { text: '\uFFFD', unclear: true } : { text: t }; }
  // Some formats show words in place of a number, such as "No" for zero. A dash is still a zero.
  if (!digits && /[\p{L}\p{N}]/u.test(s.before)) return { text: s.before.trim() };
  if (s.rest.includes('%')) return { text: `${tidy(v * 100)}%` };
  // `0.0,,"M"` shows millions. The number is given in full, so the letter would be wrong beside it.
  if (/[0#?],+(?:\.|[^0#?,]|$)/.test(s.rest)) return { text: plain + (s.after || s.before ? currency(s) : '') };
  const word = (x: string) => (/[\p{L}\p{Sc}]/u.test(x) ? x.replace(/[()]/g, '') : '');
  return { text: digits ? `${word(s.before)}${plain}${word(s.after)}`.trim() : plain };
}
const currency = (s: Section): string => { const c = /\p{Sc}/u.exec(s.before + s.after)?.[0]; return c ? ` ${c}` : ''; };
