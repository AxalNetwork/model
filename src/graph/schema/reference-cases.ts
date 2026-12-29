/** Made schemas and statements. A case holds only texts: what is right comes from SQLite when it runs. */
import { AxalError } from '#shared';
import type { DatabaseRule } from './history.ts';
import { compareSchema, compareStatement, openReference, type Outcome } from './reference.ts';

export interface ReferenceCase { id: string; area: string; /** Migration files by name, in any order. */ files: Record<string, string>; statements: string[] }
const RULE: DatabaseRule = { database: 'made', bindings: [], migrations: 'migrations', baseline: null, statedIn: 'fixture' };

export function readCases(text: string): ReferenceCase[] {
  const bad = (why: string): never => { throw new AxalError('INVALID_INPUT', `reference cases: ${why}`); };
  let data: unknown;
  try { data = JSON.parse(text); } catch { return bad('not JSON'); }
  if (!Array.isArray(data)) return bad('not a list');
  const seen = new Set<string>();
  return data.map((one: Partial<ReferenceCase> | null) => {
    if (!one || typeof one.id !== 'string' || !one.id || typeof one.area !== 'string' || !one.files || typeof one.files !== 'object' || Array.isArray(one.files) || !Array.isArray(one.statements)) return bad(`a case without id, area, files or statements: ${one?.id ?? '?'}`);
    if (seen.has(one.id)) return bad(`two cases named ${one.id}`);
    seen.add(one.id);
    if (Object.entries(one.files).some(([name, sql]) => !/^[\w.-]+\.sql$/.test(name) || typeof sql !== 'string') || one.statements.some((sql) => typeof sql !== 'string')) return bad(`${one.id} has a file or a statement that is not text`);
    return one as ReferenceCase;
  });
}

export interface CaseResult { files: Outcome[]; facts: Outcome[]; statements: Outcome[] }
export function runCases(cases: readonly ReferenceCase[]): CaseResult {
  const out: CaseResult = { files: [], facts: [], statements: [] };
  for (const one of cases) {
    const files = Object.entries(one.files).map(([name, text]) => ({ path: `${RULE.migrations}/${name}`, text }));
    const [db, strict] = [openReference(), openReference(false)];
    try {
      const label = (list: Outcome[]): Outcome[] => list.map((item) => ({ ...item, detail: `${one.id}: ${item.detail}` }));
      const { files: applied, facts, schema, ran } = compareSchema(RULE, files, db);
      for (const path of ran) try { strict.exec(files.find((file) => file.path === path)!.text); } catch { /* The first database gave the answer for files. */ }
      out.files.push(...label(applied));
      out.facts.push(...label(facts));
      out.statements.push(...label(one.statements.map((sql) => compareStatement(sql, schema, db, strict))));
    } finally { db.close(); strict.close(); }
  }
  return out;
}
