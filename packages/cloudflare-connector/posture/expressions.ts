import type { Rule, Ruleset } from './contract.ts';

/**
 * How many of a zone's requests an expression matches. `some` also stands for "we cannot tell which".
 * `most` is some or all of them: it depends on a list that nobody can see, and an empty one makes it all.
 */
export type Reach = 'all' | 'most' | 'none' | 'some' | 'undecided';
export type ZoneFacts = { zone: string; plan: string | null };
const PLANS: Record<string, string> = { ENT: 'enterprise', BIZ: 'business', PRO: 'pro', FREE: 'free' };

/** Conditions that hold for every request: each path starts with a slash and each request has a host. */
const ALWAYS = [/^starts_with\((?:http\.request\.uri(?:\.path)?|raw\.http\.request\.uri(?:\.path)?), "\/?"\)$/, /^http\.request\.uri(?:\.path)? (?:contains|matches|wildcard) "(?:\/|\/?\*|\^?\/?\.\*\$?)"$/, /^http\.(?:host|request\.uri\.path|request\.method) (?:ne|!=) ""$/, /^len\(http\.request\.uri\.path\) (?:gt|>) 0$/, /^ip\.src in \{0\.0\.0\.0\/0 ::\/0\}$/];

/** Splits on a word such as `and`, outside quotes, brackets and sets. */
function split(text: string, words: readonly string[]): string[] {
  const parts: string[] = [];
  let depth = 0; let quoted = false; let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) { if (ch === '\\') i += 1; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === '(' || ch === '{') depth += 1;
    else if (ch === ')' || ch === '}') depth -= 1;
    else if (depth === 0) for (const word of words) if (text.startsWith(word, i) && /^$|[\s)]/.test(text[i - 1] ?? '') && /^$|[\s(]/.test(text[i + word.length] ?? '')) { parts.push(text.slice(from, i)); from = i + word.length; i = from - 1; break; }
  }
  return [...parts, text.slice(from)].map((p) => p.trim());
}
function unwrap(text: string): string {
  let t = text.trim();
  while (t.startsWith('(')) {
    let depth = 0; let quoted = false; let end = -1;
    for (let i = 0; i < t.length && end < 0; i += 1) {
      if (quoted) { if (t[i] === '\\') i += 1; else if (t[i] === '"') quoted = false; } else if (t[i] === '"') quoted = true; else if (t[i] === '(') depth += 1; else if (t[i] === ')') { depth -= 1; if (depth === 0) end = i; }
    }
    if (end !== t.length - 1) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

/**
 * A condition as logic. An atom is one comparison. Its value for a request is not known, but the same
 * comparison always has the same value, so `ssl or not ssl` holds for everybody.
 */
type Node = { op: 'and' | 'or'; of: Node[] } | { op: 'not'; of: Node } | { op: 'atom'; name: string } | { op: 'const'; value: boolean };
/** Values that an atom can have for the whole zone when the capture does not say: `null` means that it differs by request. */
type Open = Map<string, readonly (boolean | null)[]>;
const MAX_ATOMS = 12;
const MAYBE_EMPTY: readonly (boolean | null)[] = [null, false];

function parse(expression: string, facts: ZoneFacts, open: Open): Node {
  const text = unwrap(expression);
  for (const [op, words] of [['or', ['or', '||']], ['and', ['and', '&&']]] as const) { const parts = split(text, words); if (parts.length > 1) return { op, of: parts.map((p) => parse(p, facts, open)) }; }
  const negated = NEGATED.exec(text)?.[1];
  if (negated) return { op: 'not', of: parse(negated, facts, open) };
  if (text === 'true' || text === 'false') return { op: 'const', value: text === 'true' };
  if (ALWAYS.some((p) => p.test(text))) return { op: 'const', value: true };
  const [, field = '', operator = '', rest = ''] = /^([a-z_][\w.()[\]"-]*)\s+(eq|==|ne|!=|in)\s+(.+)$/s.exec(text) ?? [];
  if (operator === 'ne' || operator === '!=') return { op: 'not', of: parse(`${field} eq ${rest}`, facts, open) };
  const name = text.replace(' == ', ' eq ').replace(/\s+/g, ' ');
  const zone = /^cf\.zone\.(name|plan)$/.exec(field)?.[1];
  // A list that is not in the capture can hold this zone, every host, or neither. Any other list differs by request, or is empty.
  if (rest.trimStart().startsWith('$')) { open.set(name, zone ? [true, false] : /http\.host/.test(field) ? [true, null] : MAYBE_EMPTY); return { op: 'atom', name }; }
  if (!zone) return { op: 'atom', name };
  const own = zone === 'plan' ? facts.plan : facts.zone.toLowerCase();
  if (own === null) { open.set(name, [true, false]); return { op: 'atom', name }; }
  return { op: 'const', value: [...rest.matchAll(/"([^"]*)"/g)].some(([, v = '']) => (zone === 'plan' ? PLANS[v] ?? v : v.toLowerCase()) === own) };
}
const atoms = (n: Node): string[] => (n.op === 'atom' ? [n.name] : n.op === 'const' ? [] : n.op === 'not' ? atoms(n.of) : n.of.flatMap(atoms));
const holds = (n: Node, value: ReadonlyMap<string, boolean>): boolean => (n.op === 'const' ? n.value : n.op === 'atom' ? value.get(n.name) === true : n.op === 'not' ? !holds(n.of, value) : n.op === 'and' ? n.of.every((x) => holds(x, value)) : n.of.some((x) => holds(x, value)));

export function reach(expression: string, facts: ZoneFacts): Reach {
  const open: Open = new Map(); const tree = parse(expression, facts, open);
  const names = [...new Set(atoms(tree))];
  if (names.length > MAX_ATOMS) return 'undecided';
  /** Tries every combination of the comparisons that differ by request. */
  const outcome = (fixed: ReadonlyMap<string, boolean>): Reach => {
    const free = names.filter((n) => !fixed.has(n)); let yes = false; let no = false;
    for (let bits = 0; bits < 2 ** free.length && !(yes && no); bits += 1) { if (holds(tree, new Map([...fixed, ...free.map((n, i) => [n, (bits >> i & 1) === 1] as const)]))) yes = true; else no = true; }
    return yes && no ? 'some' : yes ? 'all' : 'none';
  };
  const over = (values: (v: readonly (boolean | null)[]) => readonly (boolean | null)[]): Set<Reach> => {
    let cases: Map<string, boolean>[] = [new Map()];
    for (const [name, all] of open) cases = cases.flatMap((c) => values(all).map((v) => (v === null ? c : new Map([...c, [name, v]]))));
    return new Set(cases.map(outcome));
  };
  const [first, ...more] = over((v) => (v === MAYBE_EMPTY ? [null] : v));
  if (first === undefined || more.length > 0) return 'undecided';
  return first !== 'all' && over((v) => v).has('all') ? 'most' : first;
}

/** Enabled rules of one phase that can match a request of this zone, account rules included. */
export function active(rulesets: readonly Ruleset[], phase: string, facts: ZoneFacts): { rule: Rule; reach: Reach }[] {
  return rulesets.filter((r) => r.phase === phase).flatMap((r) => r.rules).filter((rule) => rule.enabled).map((rule) => ({ rule, reach: reach(rule.expression, facts) })).filter((r) => r.reach !== 'none');
}
const NEGATED = /^(?:not\s+|not(?=\()|!)(.+)$/s;
/** Removes outer brackets and pairs of negations. */
function positive(text: string): string {
  const t = unwrap(text); if (split(t, ['or', '||', 'and', '&&']).length > 1) return t;
  const inner = NEGATED.exec(t)?.[1]; const twice = inner === undefined ? undefined : NEGATED.exec(unwrap(inner))?.[1];
  return twice === undefined || split(unwrap(inner ?? ''), ['or', '||', 'and', '&&']).length > 1 ? t : positive(twice);
}
/** Whether a rule tests a flag, for a host, without negating the flag. A rule that names no host covers all of them. */
export function testsFlag(expression: string, flag: string, host: string): boolean {
  const text = positive(expression);
  const either = split(text, ['or', '||']);
  if (either.length > 1) return either.some((e) => testsFlag(e, flag, host));
  const terms = split(text, ['and', '&&']).map(positive);
  const isFlag = (t: string): boolean => t === flag || t === `${flag} eq true` || t === `${flag} == true` || (split(t, ['or', '||']).length > 1 && testsFlag(t, flag, host));
  if (!terms.some(isFlag)) return false;
  return terms.every((t) => {
    const [, operator, rest = ''] = /^(?:lower\()?http\.host\)?\s+(eq|==|in)\s+(.+)$/s.exec(t) ?? [];
    return operator === undefined ? !/^http\.host\b/.test(t) : [...rest.matchAll(/"([^"]*)"/g)].some(([, v]) => v?.toLowerCase() === host);
  });
}
