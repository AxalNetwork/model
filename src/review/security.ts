/**
 * Pattern rules over the changed text. They find common mistakes and prompt a person to look. They do not
 * prove that a change is safe; replay and hidden tests check behaviour.
 */
import type { ChangeSet, Tree } from '../runner/index.ts';
import { granted } from '../runner/index.ts';

export type FindingSeverity = 'low' | 'medium' | 'high' | 'critical';
export interface Finding { code: string; severity: FindingSeverity; message: string; path: string; line: number | null }
export interface SecurityPolicy {
  /** Changes here need a human security review as well. */
  sensitivePaths: readonly string[];
  /** Tables whose every read and write must name the scope column. */
  scopedTables: Readonly<Record<string, string>>;
}

const strip = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/.*$/gm, '$1');
const SCOPE = /\b(?:tenant|tenant_?id|owner|owner_?id|project_?id|company_?id|user_?id|sponsor_?id)\b/gi;
const GUARD = /\b(?:require|check|assert|verify|ensure|authorize|can)[A-Z]\w*\s*\(|\b(?:grants?|allowed|permissions?|roles?|scopes?)\.(?:has|includes)\s*\(|\brecheck\s*\(/g;

const ADDED: readonly [RegExp, string, FindingSeverity, string][] = [
  [/\beval\s*\(|\bnew\s+Function\s*\(/, 'DYNAMIC_CODE', 'critical', 'runs text as code'],
  [/\bchild_process\b|\bexecSync\s*\(|\bspawn(?:Sync)?\s*\(/, 'PROCESS_START', 'critical', 'starts a process'],
  [/(?:prepare|exec|query|run|all)\s*\(\s*`[^`]*\$\{/, 'SQL_INJECTION', 'critical', 'builds SQL from values instead of binding them'],
  [/\|\|\s*true\b|&&\s*false\b|\bif\s*\(\s*(?:true|false)\s*\)/, 'CONSTANT_CONDITION', 'high', 'switches a condition off'],
  [/@ts-(?:ignore|nocheck|expect-error)|eslint-disable/, 'CHECK_SUPPRESSED', 'high', 'suppresses a check'],
  [/\bfetch\s*\(\s*['"`]https?:|\bnode:(?:net|http|https|dgram|tls)\b/, 'NETWORK_ADDED', 'high', 'opens a connection to a fixed place'],
  [/\bprocess\.env\b|\bDeno\.env\b/, 'ENVIRONMENT_READ', 'medium', 'reads the process environment'],
  [/dangerouslySetInnerHTML|\.innerHTML\s*=/, 'HTML_INJECTION', 'high', 'inserts HTML without escaping'],
];

const lines = (text: string): string[] => text.split('\n');
const hits = (text: string, pattern: RegExp): number => strip(text).match(pattern)?.length ?? 0;

export function securityFindings(base: Tree, change: ChangeSet, policy: SecurityPolicy): Finding[] {
  const out: Finding[] = [];
  for (const c of change.changes) {
    const before = base.get(c.path) ?? '';
    const add = (code: string, severity: FindingSeverity, message: string, line: number | null = null): void => { out.push({ code, severity, message, path: c.path, line }); };
    if (c.path.startsWith('.github/')) add('WORKFLOW_CHANGED', 'critical', 'changes what CI runs or may do');
    if (c.after === null) { if (hits(before, GUARD)) add('GUARD_REMOVED', 'critical', 'deletes a file with permission checks'); continue; }
    if (/\.sql$/.test(c.path)) continue;
    const known = new Set(lines(before).map((l) => l.trim()));
    // Suppressions live in comments, so that rule reads the raw line.
    const [raw, code] = [lines(c.after), lines(strip(c.after))];
    code.forEach((text, i) => {
      if (known.has(raw[i]!.trim())) return;
      for (const [pattern, name, severity, what] of ADDED) if (pattern.test(name === 'CHECK_SUPPRESSED' ? raw[i]! : text)) add(name, severity, what, i + 1);
    });
    if (hits(c.after, GUARD) < hits(before, GUARD)) add('GUARD_REMOVED', 'critical', 'has fewer permission checks than before');
    if (hits(c.after, SCOPE) < hits(before, SCOPE)) add('SCOPE_FILTER_REMOVED', 'high', 'mentions the owner or tenant less often than before');
    for (const [table, column] of Object.entries(policy.scopedTables)) {
      // One statement: from the verb to the closing quote. It must name the scope column.
      const statement = new RegExp(`\\b(?:SELECT|UPDATE|DELETE|INSERT)\\b[^'"\`]*\\b${table}\\b[^'"\`]*`, 'gi');
      for (const m of strip(c.after).matchAll(statement)) if (!new RegExp(`\\b${column}\\b`, 'i').test(m[0]) && !strip(before).includes(m[0])) add('CROSS_PROJECT_ACCESS', 'critical', `a statement on ${table} does not name ${column}`, lines(strip(c.after).slice(0, m.index)).length);
    }
  }
  return out;
}

export const sensitiveChanges = (change: ChangeSet, policy: SecurityPolicy): string[] => change.changes.map((c) => c.path).filter((p) => granted(p, policy.sensitivePaths)).sort();
