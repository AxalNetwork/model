import type { Rule, Ruleset } from './contract.ts';

/** How many of a zone's requests an expression matches. `some` also stands for "we cannot tell which". */
export type Reach = 'all' | 'none' | 'some' | 'undecided';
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

export function reach(expression: string, facts: ZoneFacts): Reach {
  const text = unwrap(expression);
  const either = split(text, ['or', '||']);
  if (either.length > 1) { const all = either.map((e) => reach(e, facts)); return all.includes('all') ? 'all' : all.includes('undecided') ? 'undecided' : all.every((r) => r === 'none') ? 'none' : 'some'; }
  const both = split(text, ['and', '&&']);
  if (both.length > 1) { const all = both.map((e) => reach(e, facts)); return all.includes('none') ? 'none' : all.includes('undecided') ? 'undecided' : all.every((r) => r === 'all') ? 'all' : 'some'; }
  const negated = /^(?:not\s+|not(?=\()|!)(.+)$/s.exec(text)?.[1];
  if (negated) { const r = reach(negated, facts); return r === 'all' ? 'none' : r === 'none' ? 'all' : r; }
  if (text === 'true') return 'all';
  if (text === 'false') return 'none';
  if (ALWAYS.some((p) => p.test(text))) return 'all';
  const [, field, operator, rest = ''] = /^cf\.zone\.(name|plan)\s+(eq|==|ne|!=|in)\s+(.+)$/s.exec(text) ?? [];
  if (!field) return 'some';
  if (rest.trimStart().startsWith('$')) return 'undecided'; // a list that is not part of the capture
  const values = [...rest.matchAll(/"([^"]*)"/g)].map(([, v = '']) => (field === 'plan' ? PLANS[v] ?? v : v.toLowerCase()));
  const own = field === 'plan' ? facts.plan : facts.zone.toLowerCase();
  if (own === null) return 'undecided';
  return values.includes(own) === (operator !== 'ne' && operator !== '!=') ? 'all' : 'none';
}

/** Enabled rules of one phase that can match a request of this zone, account rules included. */
export function active(rulesets: readonly Ruleset[], phase: string, facts: ZoneFacts): { rule: Rule; reach: Reach }[] {
  return rulesets.filter((r) => r.phase === phase).flatMap((r) => r.rules).filter((rule) => rule.enabled).map((rule) => ({ rule, reach: reach(rule.expression, facts) })).filter((r) => r.reach !== 'none');
}
/** Whether a rule tests a flag, for a host, without negating the flag. A rule that names no host covers all of them. */
export function testsFlag(expression: string, flag: string, host: string): boolean {
  const text = unwrap(expression);
  const either = split(text, ['or', '||']);
  if (either.length > 1) return either.some((e) => testsFlag(e, flag, host));
  const terms = split(text, ['and', '&&']).map(unwrap);
  const isFlag = (t: string): boolean => t === flag || t === `${flag} eq true` || t === `${flag} == true` || (split(t, ['or', '||']).length > 1 && testsFlag(t, flag, host));
  if (!terms.some(isFlag)) return false;
  return terms.every((t) => {
    const [, operator, rest = ''] = /^(?:lower\()?http\.host\)?\s+(eq|==|in)\s+(.+)$/s.exec(t) ?? [];
    return operator === undefined ? !/^http\.host\b/.test(t) : [...rest.matchAll(/"([^"]*)"/g)].some(([, v]) => v?.toLowerCase() === host);
  });
}
