/**
 * Which column each value of a SQL statement goes to, in the order of `.bind(…)`.
 *
 * `UPDATE t SET a = ? WHERE id = ? AND project_id = ?` gives a, id, project_id. A value whose column is not plain from the
 * tokens gets none, and is never matched by its place in a list alone.
 */
import { HOLE, isName, looksLikeSql, statements, tokenize, type Token } from './sql.ts';

export interface SqlSlot {
  /** Null when no single column is compared with it or set to it. */
  column: string | null;
  /** `where` chooses rows. `set` and `insert` write the value. */
  use: 'where' | 'set' | 'insert' | 'other';
  /** `=` and `in` hold the row to the value. Any other comparison does not. */
  op: '=' | 'in' | 'other';
  /** Table of the inner query that the value stands in, or null for the statement itself. */
  inner: string | null;
  /** False for an inner query that names no column of the statement: `EXISTS (SELECT 1 FROM users WHERE id = ?)` says nothing about the row. */
  joined: boolean;
  /** The value is a JSON list, and the column is held to what is in it: `id IN (SELECT value FROM json_each(?))`. */
  json?: true;
  /** The value stands in one of several alternatives: which `OR` it is, which side, and how many sides there are. */
  either: { group: number; arm: number; arms: number } | null;
}
export interface SqlSlots {
  slots: SqlSlot[];
  /** Values written before the first and after the last part that is put together at run time. Null when no such part exists. */
  around: { before: number; after: number } | null;
  /** The same in the order of the text. `list` is a part in `id IN (…)`, `set` one among the assignments of an update. Null when the values are numbered. */
  parts: SqlPart[] | null;
}
export type SqlPart = { slot: SqlSlot } | { hole: 'list'; slot: SqlSlot } | { hole: 'set' | 'other' };

const STOP = new Set(['WHERE', 'ON', 'SET', 'SELECT', 'VALUES', 'ORDER', 'GROUP', 'LIMIT', 'OFFSET', 'RETURNING', 'DO', 'FROM', 'HAVING', 'UNION']);
const WRAPS = /^(?:LOWER|UPPER|TRIM|COALESCE|IFNULL|CAST|ABS|DATE|DATETIME|NULLIF)$/;

/** One statement only: a text with several has no single list of values. `template` reads `${x}` of a tagged template as a value. */
export function sqlSlots(text: string, template = false): SqlSlots | null {
  if (!looksLikeSql(text)) return null;
  const all = statements(tokenize(text));
  if (all.length !== 1) return null;
  const tokens = all[0]!;
  const word = (at: number): string => (tokens[at]?.kind === 'word' ? tokens[at]!.upper : '');
  const isValue = (token: Token | undefined): boolean => token !== undefined && (token.text === '?' || (template && token.text === HOLE));
  /** For each token: the open brackets around it, innermost last, as places in the list. */
  const open: number[][] = [];
  const close = new Map<number, number>();
  const stack: number[] = [];
  tokens.forEach((token, i) => {
    if (token.text === ')') { const from = stack.pop(); if (from !== undefined) close.set(from, i); }
    open.push([...stack]);
    if (token.text === '(') stack.push(i);
  });
  const depthOf = (at: number): number => open[at]!.length;
  const same = (at: number, other: number): boolean => depthOf(at) === depthOf(other) && open[at]!.at(-1) === open[other]!.at(-1);

  /** The last clause word before a place, on the same level. */
  const clause = (at: number): { word: string; at: number } | null => {
    for (let i = at; i >= 0; i -= 1) if (same(i, at) && STOP.has(word(i)) && !(word(i) === 'ON' && word(i + 1) === 'CONFLICT')) return { word: word(i), at: i };
    return null;
  };
  const outside = (at: number): string => { for (let place = at; ;) { const found = clause(place); if (found) return found.word; const up = open[place]!.at(-1); if (up === undefined) return 'none'; place = up; } };
  const query = (at: number): number | null => { for (const from of [...open[at]!].reverse()) if (['SELECT', 'WITH'].includes(word(from + 1))) return from; return null; };
  const tableIn = (from: number): string | null => { for (let i = from + 1; i < (close.get(from) ?? tokens.length); i += 1) if (word(i) === 'FROM' && open[i]!.at(-1) === from) { const name = tokens[i + 1]; return isName(name) && !name.text.includes(HOLE) ? name.text.toLowerCase() : null; } return null; };
  /** Whether every inner query around a place is held to the row: by `IN`, by `=`, or by a column of a table that it does not read itself. */
  const joinedAt = (at: number): boolean => [...open[at]!].filter((from) => ['SELECT', 'WITH'].includes(word(from + 1))).every((from) => {
    if (word(from - 1) !== 'EXISTS') return word(from - 1) === 'IN' || tokens[from - 1]?.text === '=';
    const own = new Set<string>();
    const to = close.get(from) ?? tokens.length;
    for (let i = from + 1; i < to; i += 1) if ((word(i) === 'FROM' || word(i) === 'JOIN' || (tokens[i]!.text === ',' && clause(i)?.word === 'FROM')) && isName(tokens[i + 1])) { own.add(tokens[i + 1]!.text.toLowerCase()); const alias = tokens[i + (word(i + 2) === 'AS' ? 3 : 2)]; if (isName(alias)) own.add(alias.text.toLowerCase()); }
    for (let i = from + 1; i < to; i += 1) if (tokens[i]!.text === '.' && isName(tokens[i - 1]) && !own.has(tokens[i - 1]!.text.toLowerCase())) return true;
    return false;
  });
  /** The column that ends at `at`: `x`, `t.x` or `LOWER(t.x)`. */
  const columnEnding = (at: number): string | null => {
    const token = tokens[at];
    if (token?.text === ')') { const from = [...close].find(([, to]) => to === at)?.[0]; return from !== undefined && WRAPS.test(word(from - 1)) ? columnStarting(from + 1) : null; }
    return isName(token) && token.kind !== 'string' && !token.text.includes(HOLE) && !STOP.has(token.upper) ? token.text.toLowerCase() : null;
  };
  const columnStarting = (at: number): string | null => {
    const token = tokens[at];
    if (tokens[at + 1]?.text === '(' && WRAPS.test(word(at))) return columnStarting(at + 2);
    if (!isName(token) || token.kind === 'string' || token.text.includes(HOLE)) return null;
    if (tokens[at + 1]?.text === '.') return columnStarting(at + 2);
    return tokens[at + 1]?.text === '(' ? null : token.text.toLowerCase();
  };
  const listAt = (from: number, at: number): number => { let n = 0; for (let i = from + 1; i < at; i += 1) if (tokens[i]!.text === ',' && open[i]!.at(-1) === open[from + 1]!.at(-1) && depthOf(i) === depthOf(from + 1)) n += 1; return n; };
  const into = tokens.findIndex((_, i) => word(i) === 'INTO');
  let fields: string[] = [];
  if (into >= 0) { let i = into + 2; if (tokens[i]?.text === '.') i += 2; if (tokens[i]?.text === '(') fields = tokens.slice(i + 1, close.get(i)).filter((token) => token.text !== ',').map((token) => token.text.toLowerCase()); }

  const groups = new Map<number, number>();
  /** The `OR` levels between a value and the start of its `WHERE`. */
  const eitherOf = (at: number, start: number): SqlSlot['either'] => {
    const found: NonNullable<SqlSlot['either']>[] = [];
    const levels = [...open[at]!.filter((from) => from > start), at];
    for (const level of levels) {
      const inside = level === at ? open[at]!.at(-1) : open[level]!.at(-1);
      const [from, to] = [inside !== undefined && inside > start ? inside : start, inside !== undefined ? close.get(inside) ?? tokens.length : tokens.length];
      const ors: number[] = [];
      for (let i = from + 1; i < to; i += 1) if (open[i]!.at(-1) === inside) { if (word(i) === 'OR') ors.push(i); else if (i > at && ['ORDER', 'GROUP', 'LIMIT', 'RETURNING', 'UNION'].includes(word(i))) break; }
      if (ors.length) { const group = groups.get(from) ?? groups.size; groups.set(from, group); found.push({ group, arm: ors.filter((or) => or < at).length, arms: ors.length + 1 }); }
    }
    // Alternatives inside alternatives are not worked out: the value then never stands for the whole.
    return found.length > 1 ? { ...found[0]!, arms: Infinity } : found[0] ?? null;
  };

  /** `IN (SELECT value FROM json_each(?))` is a list that arrives as one text. Gives the bracket of the `IN`. */
  const jsonList = (at: number): number | null => {
    const call = open[at]!.at(-1);
    const from = open[at]!.at(-2);
    if (call === undefined || from === undefined || word(call - 1) !== 'JSON_EACH' || word(call - 2) !== 'FROM' || call !== at - 1 || close.get(call) !== at + 1 || close.get(from) !== at + 2 || word(from - 1) !== 'IN') return null;
    return /^SELECT(CAST\()?VALUE(ASINTEGER\)|ASTEXT\))?$/.test(tokens.slice(from + 1, call - 2).map((token) => token.upper).join('')) ? from : null;
  };
  const read = (at: number): SqlSlot => {
    const list = jsonList(at);
    if (list !== null) return { ...readAt(at, list), json: true };
    return readAt(at, null);
  };
  /** `inside` is the bracket of an `IN`, when the value does not stand in it by itself. */
  const readAt = (at: number, inside: number | null): SqlSlot => {
    let here = inside === null ? at : inside + 1;
    // `LOWER(?)`, `COALESCE(?, name)`: the value, written another way.
    while (tokens[open[here]!.at(-1) ?? -1]?.text === '(' && WRAPS.test(word(open[here]!.at(-1)! - 1)) && word(open[here]!.at(-1)! + 1) !== 'SELECT' && open[here]!.at(-1)! + 1 === here) here = open[here]!.at(-1)! - 1;
    const end = here === at ? at : close.get(here + 1)!;
    const bracket = open[here]!.at(-1);
    const from = query(inside ?? here);
    const inner = from === null ? null : tableIn(from);
    let column: string | null = null;
    let op: SqlSlot['op'] = 'other';
    let around = here;
    if (tokens[here - 1]?.text === '=' && !['<', '>', '!'].includes(tokens[here - 2]?.text ?? '')) { column = columnEnding(here - (tokens[here - 2]?.text === '=' ? 3 : 2)); op = '='; }
    else if (word(here - 1) === 'IS' && word(here - 2) !== 'NOT') { column = columnEnding(here - 2); op = '='; }
    else if (tokens[end + 1]?.text === '=') { column = columnStarting(end + (tokens[end + 2]?.text === '=' ? 3 : 2)); op = '='; }
    else if (bracket !== undefined && word(bracket - 1) === 'IN') { around = bracket - 1; column = word(bracket - 2) === 'NOT' ? null : columnEnding(bracket - 2); op = 'in'; }
    else if (['<', '>', '='].includes(tokens[here - 1]?.text ?? '')) { let i = here - 1; while (['<', '>', '=', '!'].includes(tokens[i]?.text ?? '')) i -= 1; column = columnEnding(i); }
    // A comparison can stand in brackets of its own, as in `WHERE (a = ? OR b = ?)`.
    let place = around;
    let holder = clause(place);
    while (!holder && open[place]!.length) { place = open[place]!.at(-1)!; if (word(place + 1) === 'SELECT') break; holder = clause(place); }
    if (tokens[around - 1]?.upper === 'NOT' || word(place - 1) === 'NOT') op = 'other';
    const by = holder?.word ?? '';
    if (by === 'WHERE' || by === 'ON' || by === 'HAVING') {
      const optional = by === 'ON' && ((): boolean => { for (let i = holder!.at; i >= 0; i -= 1) if (word(i) === 'JOIN') return word(i - 1) === 'LEFT' || word(i - 2) === 'LEFT'; return false; })();
      // The rows of an inner query choose rows of the statement only from its own `WHERE`, and not when they are what is kept out.
      const outer = from === null ? '' : outside(from);
      const denied = from !== null && (word(from - 1) === 'IN' || word(from - 1) === 'EXISTS') && word(from - 2) === 'NOT';
      return { column, use: optional || !['', 'WHERE', 'ON', 'HAVING', 'FROM'].includes(outer) ? 'other' : 'where', op: denied ? 'other' : op, inner, joined: joinedAt(inside ?? at), either: eitherOf(around, holder!.at) };
    }
    if (by === 'SET') {
      // `name = COALESCE(?, name)` and `count = count + ?` write the column that starts the item.
      let start = place;
      while (start > holder!.at + 1 && !(tokens[start - 1]!.text === ',' && same(start - 1, holder!.at))) start -= 1;
      return { column: columnStarting(start), use: 'set', op: tokens[start + 1]?.text === '=' && here === start + 2 ? '=' : 'other', inner, joined: joinedAt(inside ?? at), either: null };
    }
    if (by === 'VALUES' && into >= 0) { const list = open[here]!.find((one) => one > holder!.at); return { column: list === undefined ? null : fields[listAt(list, here)] ?? null, use: 'insert', op: bracket === list ? '=' : 'other', inner, joined: joinedAt(inside ?? at), either: null }; }
    if (by === 'SELECT' && into >= 0 && from === null) return { column: fields[listAt(holder!.at, here)] ?? null, use: 'insert', op: '=', inner, joined: joinedAt(inside ?? at), either: null };
    return { column: null, use: 'other', op: 'other', inner, joined: joinedAt(inside ?? at), either: null };
  };

  const slots: SqlSlot[] = [];
  const parts: SqlPart[] = [];
  /** `id IN (${marks})`: the part is a list of marks, one for each value. */
  const partAt = (i: number): SqlPart | null => {
    const bracket = open[i]!.at(-1);
    // `${column} = ?`: the part is a name, which takes no value.
    if (tokens[i]!.text === HOLE && (['=', '<', '>', '!', '.'].includes(tokens[i + 1]?.text ?? '') || ['IS', 'IN', 'LIKE', 'NOT'].includes(word(i + 1)) || ['UPDATE', 'FROM', 'INTO', 'JOIN'].includes(word(i - 1)) || tokens[i - 1]?.text === '.')) return null;
    if (tokens[i]!.text === HOLE && bracket === i - 1 && close.get(bracket) === i + 1 && word(bracket - 1) === 'IN') return { hole: 'list', slot: readAt(i, null) };
    return { hole: word(0) === 'UPDATE' && !open[i]!.length && clause(i)?.word === 'SET' ? 'set' : 'other' };
  };
  const holes = template ? [] : tokens.flatMap((token, i) => (token.text.includes(HOLE) ? [i] : []));
  let numbered = false;
  let plain = false;
  tokens.forEach((token, i) => {
    if (!template && token.text.includes(HOLE)) { const part = partAt(i); if (part) parts.push(part); return; }
    if (!isValue(token)) return;
    // `?2` takes the second value, wherever it stands.
    const next = tokens[i + 1];
    const number = next && next.start === token.end && /^\d+$/.test(next.text) ? Number(next.text) : null;
    if (number === null) { plain = true; const slot = read(i); slots.push(slot); parts.push({ slot }); return; }
    numbered = true;
    // The number is a token of its own, which `read` would take for the end of the comparison.
    const slot = read(i);
    const known = slots[number - 1];
    // Used twice: the place that chooses rows says more than the one that writes.
    if (!known || (known.use !== 'where' && slot.use === 'where')) slots[number - 1] = slot;
  });
  if (numbered && plain) return null;
  for (let i = 0; i < slots.length; i += 1) slots[i] ??= { column: null, use: 'other', op: 'other', inner: null, joined: true, either: null };
  const count = (from: number, to: number): number => tokens.slice(from, to).filter((token) => isValue(token)).length;
  return { slots, parts: numbered ? null : parts, around: holes.length ? { before: numbered ? 0 : count(0, holes[0]!), after: numbered ? 0 : count(holes.at(-1)! + 1, tokens.length) } : null };
}
